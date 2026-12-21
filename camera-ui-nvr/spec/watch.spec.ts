import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { callAssistantTool } from '../src/assistant.js';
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

const coloured = (objects: [number, number, number][]) => {
  const size = W * H;
  const data = new Uint8Array(size * 3).fill(128);
  data.set(view(objects.map(([x]) => x)));
  for (const [left, u, v] of objects)
    for (let row = 24; row < 60; row++) {
      const offset = row * W + left;
      data.fill(u, size + offset, size + offset + 36);
      data.fill(v, 2 * size + offset, 2 * size + offset + 36);
    }
  return data;
};
const red = coloured([[24, 90, 222]]);
assert.equal(await locate(red, coloured([[108, 212, 105]]), area), undefined, 'matching pattern, opposite hue');
const match = await locate(
  red,
  coloured([
    [24, 212, 105],
    [108, 103, 183],
  ]),
  area,
);
assert.equal(match?.moved, true);
assert.equal(match?.colourCompared, true);
assert.equal(
  await locate(
    red,
    coloured([
      [24, 90, 222],
      [108, 90, 222],
    ]),
    area,
  ),
  undefined,
);
assert.equal((await locate(red, coloured([[108, 128, 128]]), area))?.colourCompared, false, 'infrared');
assert.equal(
  (
    await locate(
      original,
      moved.map((v) => Math.round(v * 0.78)),
      area,
    )
  )?.moved,
  true,
  'dimmer',
);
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
interrupt = undefined;
await act('remember_object', { camera: 'Door', area });
const short = {
  ...host,
  archiveTimes: (cameraId: string) => [
    { cameraId, startTime: at + 60_000, endTime: at + 60_800 },
    { cameraId, startTime: at + 1000, endTime: at + 5000 },
  ],
};
const lookup = await objectMemory(short, 'object_memory', { object: 'toy', checkLatest: true }, ctx);
assert.deepEqual(
  lookup.references?.map((r) => r.timestamp),
  [at, at + 60400],
);
const missing = await objectMemory({ ...host, inspect: async () => new Map() }, 'object_memory', { object: 'toy' }, ctx);
assert.equal((missing.content as { sourceFrameAvailable: boolean }).sourceFrameAvailable, false);
assert.equal(missing.references?.length, 0);
interrupt = () => act('forget_object');
const removed = await act('object_memory');
assert.ok(removed.error && !removed.images && !removed.content);
interrupt = undefined;
await act('remember_object', { camera: 'Door', area });
const request = { object: 'toy', carried: true, mode: 'appeared' };
const revoked = await callAssistantTool(
  {
    ...host,
    markedThing: async (query) => {
      await act('forget_object');
      return { state: 'uncertain', markedMs: query.atMs, pictures: { marked: old }, looks: 1 };
    },
  },
  'marked_thing',
  request,
  ctx,
);
assert.ok(revoked.error && !revoked.images && !revoked.content);
await act('remember_object', { camera: 'Door', area });
assert.ok((await callAssistantTool(host, 'marked_thing', request, { ...ctx, role: 'user' } as AssistantToolContext)).error);
const uncertain = await callAssistantTool(
  { ...host, markedThing: async (query) => ({ state: 'uncertain', markedMs: query.atMs, pictures: { marked: old }, looks: 1 }) },
  'marked_thing',
  request,
  ctx,
);
assert.ok((uncertain.content as { uncertain?: string }).uncertain);
assert.ok(!('stillThere' in (uncertain.content as object)));
console.log('watch.spec: movement, same spot, duplicates, low texture, two separate sightings, no write after forget OK');
