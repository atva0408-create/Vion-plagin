import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { checkWatch, objectMemory } from '../src/object-memory.js';
import { H, W, locate } from '../src/visual-match.js';
import type { AssistantHost } from '../src/assistant.js';
import type { AssistantToolContext } from '@camera.ui/sdk';

const bin = process.env.FFMPEG ?? 'ffmpeg';
const ctx: AssistantToolContext = { userId: 'owner', role: 'master', timezone: 'UTC', language: 'en' };
const area = { x: 24 / W, y: 24 / H, width: 36 / W, height: 36 / H };
function view(xs: number[]) {
  const gray = new Uint8Array(W * H).fill(60);
  for (const x of xs) for (let y = 0; y < 36; y++) for (let i = 0; i < 36; i++) gray[(24 + y) * W + x + i] = 35 + ((y * 19 + i * 11 + y * i * 13) % 195);
  return gray;
}
const original = view([24]);
const moved = view([108]);
assert.equal((await locate(original, moved, area))?.moved, true);
assert.equal((await locate(original, original, area))?.moved, false);
assert.equal(await locate(original, view([24, 108]), area), undefined);
assert.equal(await locate(view([]), view([]), area), undefined);
assert.equal(await locate(original, view([]), area), undefined);

const jpeg = (gray: Uint8Array) =>
  execFileSync(
    bin,
    ['-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', W + 'x' + H, '-i', 'pipe:0', '-frames:v', '1', '-q:v', '2', '-f', 'mjpeg', 'pipe:1'],
    { input: gray },
  );
const old = jpeg(original),
  fresh = jpeg(moved);
const map = new Map<string, string>();
const at = Date.now() - 400000;
let interrupt: (() => Promise<unknown>) | undefined;
const host = {
  memory: { ffmpegPath: bin, meta: (k: string) => map.get(k), setMeta: (k: string, v: string) => map.set(k, v) },
  cameras: () => [{ name: 'Door', id: 'cam' }],
  archiveTimes: (cameraId: string, from: number, to: number) => [{ cameraId, startTime: from, endTime: to }],
  inspect: async (id: string, times: number[]) => {
    if (interrupt) await interrupt();
    return new Map(times.map((t) => [t, t === at ? old : fresh]));
  },
} as unknown as AssistantHost;
const act = (action: string, data: Record<string, unknown> = {}) => objectMemory(host, action, { object: 'toy', ...data }, ctx, at);
assert.equal((await act('remember_object', { camera: 'Door', area })).error, undefined);
assert.ok((await act('watch_object', { enabled: true, __preview: true })).content);
const latest = async () =>
  (await act('object_memory')).content as { watching: boolean; known: boolean; unconfirmedMatches?: { moved: boolean }[]; lastConfirmed: { time: string } };
assert.equal((await latest()).watching, false);
await act('watch_object', { enabled: true });
const run = (elapsed: number) => checkWatch(host, [...map.keys()], at + elapsed, () => true);
await run(60000);
assert.equal((await latest()).unconfirmedMatches?.length, 0);
await run(60000);
assert.equal((await latest()).unconfirmedMatches?.length, 0);
await run(120000);
assert.equal((await latest()).unconfirmedMatches?.[0].moved, true);
assert.equal((await latest()).lastConfirmed.time, new Date(at).toISOString());
await act('watch_object', { enabled: false });
assert.equal((await latest()).watching, false);
await act('watch_object', { enabled: true });
interrupt = () => act('forget_object');
await run(180000);
assert.equal((await latest()).known, false);
console.log('watch.spec: movement, same spot, duplicates, low texture, two separate sightings, no write after forget OK');
