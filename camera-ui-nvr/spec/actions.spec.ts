// The search by what happens (actions.ts, action-pass.ts): which pieces of an event are looked at and what is cut out of
// the picture; the archive seen by the VION Video service, newest first, once a model, a private camera and a server
// that does not name them not sent, a service away or changed losing nothing; a phrase finding the moment. The service
// here is a stand-in over real HTTP: it checks the key and the sheet and answers vectors by how red the sheet is. The
// models are tested with the service (deploy/video).
// Needs ffmpeg with libx264 on PATH (or CAMERAUI_FFMPEG_PATH). Run: npx tsx spec/actions.spec.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ActionPass } from '../src/action-pass.js';
import { ActionService, isHomeAddress, PIECES_MAX, planPieces, serviceAddress } from '../src/actions.js';
import { capture } from '../src/frames.js';
import VionNvr from '../src/index.js';

import type { AddressInfo } from 'node:net';
import type { ActionPassDeps } from '../src/action-pass.js';

const FFMPEG = process.env.CAMERAUI_FFMPEG_PATH ?? 'ffmpeg';
const FFPROBE = FFMPEG.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
const T = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;

// ------------------------------------------------------------------ the pieces

type Box = [number, number, number, number];
const one = (id: number, box: Box, label = 'person') => ({ id, label, box });
const tick = (s: number, world: object[]) => ({ tMs: T + s * 1000, world });
const none = { startTime: T, endTime: T + 1000, segments: [] };
const many = (n: number, world: (s: number) => object[], step = 1) => Array.from({ length: n }, (_, i) => tick(i * step, world(i * step)));

{
  // three seconds of one falling: one piece of it, around where they were all the while
  const [piece, ...rest] = planPieces(none, many(7, (s) => [one(1, s < 1.5 ? [0.4, 0.3, 0.1, 0.4] : [0.42, 0.6, 0.25, 0.12])], 0.5) as never);
  assert.equal(rest.length, 0);
  assert.ok(piece.fromMs <= T && piece.toMs >= T + 3000 && piece.toMs - piece.fromMs <= 4000, JSON.stringify(piece));
  assert.deepEqual([piece.box.x, piece.box.y].map((v) => Number(v.toFixed(2))), [0.4, 0.3]);
  assert.ok(Math.abs(piece.box.width - 0.27) < 0.001 && Math.abs(piece.box.height - 0.42) < 0.001);
}
{
  // ten minutes of one sitting who gets up and walks away in the eighth: the pieces of the walk are among the few
  const walk = (s: number): Box => (s < 480 ? [0.2, 0.5, 0.1, 0.2] : s < 500 ? [0.2 + (s - 480) * 0.03, 0.4, 0.08, 0.35] : [0.8, 0.4, 0.08, 0.35]);
  const pieces = planPieces(none, many(600, (s) => [one(1, walk(s))]) as never);
  assert.equal(pieces.length, PIECES_MAX);
  assert.ok(pieces.filter((p) => p.toMs > T + 480_000 && p.fromMs < T + 500_000).length >= 4, JSON.stringify(pieces.map((p) => (p.fromMs - T) / 1000)));
  assert.deepEqual(pieces.map((p) => p.fromMs), pieces.map((p) => p.fromMs).sort((a, b) => a - b), 'in the order of time');
}
{
  // two close together are one picture; one across the yard and a car driving past are not in it, a parked one beside is
  const two = planPieces(none, many(4, (s) => [one(1, [0.4 + s * 0.02, 0.3, 0.1, 0.4]), one(2, [0.52, 0.3, 0.1, 0.4]), one(3, [0.02, 0.1, 0.03, 0.1])]) as never);
  assert.ok(two[0].box.x >= 0.39 && two[0].box.x + two[0].box.width >= 0.61, JSON.stringify(two));
  const car = (box: (s: number) => Box) => planPieces(none, many(4, (s) => [one(1, [0.4 + s * 0.02, 0.4, 0.05, 0.3]), one(2, box(s), 'vehicle')]) as never)[0].box;
  assert.ok(car(() => [0.5, 0.4, 0.3, 0.3]).width > 0.35, 'the car they get into');
  assert.ok(car((s) => [0.1 + s * 0.2, 0.4, 0.3, 0.3]).width < 0.2, 'the car that drives past behind them');
}
{
  // no trace: the boxes its segments kept; nobody followed, a broken trace: nothing to look at
  const kept = { startTime: T, endTime: T + 6000, segments: [{ firstSeen: T, lastSeen: T + 6000, detections: [{ label: 'person', box: { x: 0.7, y: 0.4, width: 0.1, height: 0.3 } }] }] };
  assert.deepEqual(planPieces(kept as never, []).map((p) => p.label), ['person', 'person']);
  assert.deepEqual(planPieces(none, []), []);
  assert.deepEqual(planPieces(none, [tick(0, [one(1, [0.1, 0.1, 0.1, 0.1], 'motion')]), { tMs: 'x', world: 'broken' }] as never), []);
}
{
  assert.equal(serviceAddress(' 192.168.1.50:8097/ '), 'http://192.168.1.50:8097');
  assert.equal(serviceAddress('https://video.example.com/vion/'), 'https://video.example.com/vion');
  for (const wrong of ['', undefined, 5, 'ftp://x', 'http://user:pass@x', 'http://']) assert.equal(serviceAddress(wrong), undefined, String(wrong));
  for (const home of ['http://192.168.1.5', 'http://10.0.0.2:80', 'http://gpu', 'http://gpu.local', 'http://[fd00::1]:80', 'http://127.0.0.1']) assert.ok(isHomeAddress(home), home);
  for (const out of ['http://8.8.8.8', 'https://gpu.example.com', 'http://172.32.0.1', 'http://[2001:db8::1]', 'x']) assert.ok(!isHomeAddress(out), out);
}

// ------------------------------------------------------------------ the service, a stand-in

const KEY = 'a key of the test';
const service = { model: 'vion-video-test', ready: true, status: 200, sheets: [] as { width: number; height: number; red: number[] }[], phrases: [] as object[], broken: false };
/** Size of a JPEG and how red each of its 16 frames is. */
async function sheetSeen(picture: Uint8Array) {
  const probed = spawnSync(FFPROBE, ['-v', 'error', '-f', 'image2pipe', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-i', 'pipe:0'], { input: picture, encoding: 'utf8' });
  const [width, height] = probed.stdout.trim().split(',').map(Number);
  const raw = await capture(FFMPEG, [...['-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-vf', 'scale=64:64:flags=area'], ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']], picture);
  const red = new Array<number>(16).fill(0);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) if (raw[(y * 64 + x) * 3] > 150 && raw[(y * 64 + x) * 3 + 1] < 100) red[(y >> 4) * 4 + (x >> 4)] += 1 / 256;
  return { width, height, red };
}
const vector = (red: number) => Array.from({ length: 64 }, (_, i) => (i === 0 ? red : i === 1 ? 1 - red : 0));
const http = createServer((req, res) => {
  const say = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body));
  let body = '';
  req.on('data', (d: Buffer) => (body += d.toString()));
  req.on('end', () => {
    void (async () => {
      if (req.headers.authorization !== `Bearer ${KEY}`) return say(401, {});
      if (service.status !== 200) return say(service.status, {});
      if (service.broken) return say(200, '<html>a router</html>');
      const known = { model: service.model, scoreBand: [0.1, 0.6] };
      if (req.url === '/v1/status') return say(200, { ...known, ready: service.ready, cards: ['Tesla T4', 'Tesla T4'] });
      const asked = JSON.parse(body) as { text?: string; sheets?: string[] };
      if (req.url === '/v1/text') {
        service.phrases.push(asked);
        return say(200, { ...known, embedding: vector(/красн/.test(asked.text ?? '') ? 1 : 0) });
      }
      const vectors: number[][] = [];
      for (const sheet of asked.sheets ?? []) {
        const seen = await sheetSeen(Buffer.from(sheet, 'base64'));
        service.sheets.push(seen);
        vectors.push(vector(Math.max(...seen.red) > 0.05 ? 1 : 0));
      }
      return say(200, { ...known, vectors });
    })();
  });
});
await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
const ADDRESS = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

{
  // what answers there is checked: a page of a router, a vector of nothing, another count, a redirect elsewhere
  const answering = (body: unknown, status = 200) => new ActionService('http://gpu', 'k', (async () => new Response(JSON.stringify(body), { status })) as never);
  await assert.rejects(answering('page').status(), { reason: 'failed' });
  await assert.rejects(answering({ model: 'gpt', scoreBand: [0, 1] }).status(), { reason: 'failed' });
  await assert.rejects(answering({ model: 'vion-video-1', scoreBand: [1, 0] }).status(), { reason: 'failed' });
  await assert.rejects(answering({ model: 'vion-video-1', scoreBand: [0, 1], embedding: vector(0).map(() => 0) }).phrase('x'), { reason: 'failed' });
  await assert.rejects(answering({ model: 'vion-video-1', scoreBand: [0, 1], vectors: [vector(1)] }).pieces([new Uint8Array(1), new Uint8Array(1)]), { reason: 'failed' });
  await assert.rejects(answering({ model: 'vion-video-1', scoreBand: [0, 1], ready: false, problem: 'no space\nleft' }).status(), { reason: 'failed', message: 'no space left' });
  await assert.rejects(answering({}, 401).status(), { reason: 'denied' });
  await assert.rejects(answering({}, 503).status(), { reason: 'busy' });
  await assert.rejects(new ActionService('http://127.0.0.1:1', 'k').status(), { reason: 'unreachable' });
  let asked: RequestInit | undefined;
  await new ActionService('http://gpu', 'k', (async (_: string, init: RequestInit) => ((asked = init), new Response('{}', { status: 401 }))) as never).status().catch(() => undefined);
  assert.equal(asked?.redirect, 'error', 'the key does not follow a redirect');
}

// ------------------------------------------------------------------ the recorder with it

const W = 1280;
const H = 720;
const dir = mkdtempSync(join(tmpdir(), 'nvr-actions-'));
/** Twenty seconds of a gray hall; one in red (or none) walks from the left to the right. */
function record(name: string, red: boolean, width = W): string {
  const path = join(dir, name);
  const made = spawnSync(FFMPEG, [
    ...['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i'],
    `color=0x707070:s=${W}x${H}:r=10[t];color=${red ? 'red' : '0x404040'}:s=64x216:r=10[r];[t][r]overlay=x='64+t*50':y=300:shortest=1,scale=${width}:-2,format=yuv420p`,
    ...['-t', '20', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '20', '-bf', '0', '-f', 'mpegts', path],
  ]);
  assert.equal(made.status, 0, made.stderr?.toString());
  return path;
}
function keyframesOf(file: string, startMs: number): number[][] {
  const probed = spawnSync(FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'format=start_time:packet=pos,pts_time,flags', '-of', 'json', file], { encoding: 'utf8' });
  const { format, packets } = JSON.parse(probed.stdout) as { format: { start_time: string }; packets: { pos: string; pts_time: string; flags: string }[] };
  return packets.filter((p) => p.flags.startsWith('K')).map((p) => [Number(p.pos), startMs * 1000 + Math.round((Number(p.pts_time) - Number(format.start_time)) * 1e6)]);
}

const noop = () => undefined;
const warned: string[] = [];
const logger = { log: noop, warn: (m: string) => void warned.push(m), error: console.error, debug: (m: string) => void warned.push(`debug ${m}`), attention: noop, trace: noop };
let keptFrom: { home: string[]; cloud: string[] } | undefined = { home: ['bedroom'], cloud: ['bedroom'] };
const storagePath = mkdtempSync(join(tmpdir(), 'nvr-actions-store-'));
const api = {
  storagePath,
  on: noop,
  once: noop,
  emit: noop,
  notificationManager: { publish: async () => undefined },
  coreManager: {
    assistantAccess: async () => ({ allowed: false, ...(keptFrom ? { keptFrom } : {}) }),
    getFFmpegPath: () => new Promise<string>(noop),
    getPluginsByInterface: async () => [],
  },
  proxy: { createProxy: () => ({}) },
};
const storage = { values: {} as Record<string, unknown>, getValue: async () => undefined, setValue: async () => undefined };
const nvr = new VionNvr(logger as never, api as never, storage as never);
interface Inside {
  store: { addSegment(row: object): number; sql: { prepare(sql: string): { all(...args: unknown[]): unknown[] } } };
  actions: ActionPass;
  ffmpegPath: string;
}
const inside = nvr as unknown as Inside;
inside.ffmpegPath = FFMPEG;

function recorded(cameraId: string, startMs: number, path: string, role = 'high', width = W) {
  inside.store.addSegment({
    ...{ camera_id: cameraId, role, start_us: startMs * 1000, end_us: (startMs + 20_000) * 1000, path, bytes: 1, codec: 'h264', codec_string: 'avc1' },
    ...{ width, height: (width * H) / W, video_pid: 256, audio_pid: -1, keyframes: JSON.stringify(keyframesOf(path, startMs)) },
  });
}
/** Ten seconds of the one walking, as the server sends an event with its trace. */
async function event(id: string, cameraId: string, startMs: number, label = 'person', walked = 0) {
  const ev = { id, cameraId, state: 'ended', startTime: startMs, endTime: startMs + 10_000, lastUpdate: startMs + 10_000, types: [label], triggers: [], segmentIndex: 0, segments: [] };
  const trace = Array.from({ length: 11 }, (_, s) => ({ tMs: startMs + s * 1000, world: label === 'motion' ? [] : [{ id: 1, label, box: [(64 + (walked + s) * 50) / W, 300 / H, 64 / W, 216 / H] }] }));
  await nvr.ingestDetectionEvent(cameraId, 'end' as never, ev as never, { trace } as never);
}
const looks = () => inside.store.sql.prepare('SELECT event_id AS id, pieces FROM action_looks ORDER BY event_id').all() as { id: string; pieces: number }[];
const seen = () => looks().map((r) => `${r.id} ${r.pieces}`);
const rowsOf = (id: string) => inside.store.sql.prepare('SELECT attr, ts, model FROM clip_vectors WHERE event_id = ? ORDER BY attr DESC').all(id) as { attr: number; ts: number; model: string }[];

mkdirSync(join(storagePath, 'recordings'), { recursive: true });
const HOUR = 3_600_000;
recorded('hall', T, record('red.ts', true));
recorded('hall', T, record('red-small.ts', true, 640), 'low', 640);
recorded('hall', T - HOUR, record('gray.ts', false));
recorded('bedroom', T, record('red2.ts', true));
await event('walk-red', 'hall', T);
await event('walk-gray', 'hall', T - HOUR);
await event('nobody', 'hall', T - HOUR + 5000, 'motion');
await event('not-recorded', 'hall', T - 10 * HOUR);
await event('private', 'bedroom', T);
await event('just-now', 'hall', Date.now() - 15_000);

// ---- off until an address is set: nothing sent, the search as before, the setting says so
const status = async () => String(await nvr.storageSchema.find((s) => s.key === 'actionStatus')!.onGet!());
assert.equal(await inside.actions.run(), 0);
assert.deepEqual(await nvr.searchEventsByText('красный идёт'), []);
assert.match(await status(), /^Выключен/);

// ---- what is wrong is said, and nothing is sent meanwhile
storage.values.actionService = ADDRESS;
storage.values.actionServiceKey = 'wrong';
await inside.actions.run();
assert.match(await status(), /не принимает ключ/);
storage.values.actionServiceKey = KEY;
storage.values.actionService = 'http://video.example.com';
assert.match(await status(), /https:\/\//);
storage.values.actionService = 'http://';
assert.match(await status(), /Адрес не подходит/);
storage.values.actionService = ADDRESS;
service.broken = true;
assert.match(await status(), /ошибкой: this is not the VION Video service/);
service.broken = false;
keptFrom = undefined;
await inside.actions.run();
assert.match(await status(), /Обновите сервер VION/);
service.ready = false;
keptFrom = { home: ['bedroom'], cloud: ['bedroom'] };
await inside.actions.run();
assert.match(await status(), /ещё загружает модель/);
service.ready = true;
assert.deepEqual([service.sheets.length, seen()], [0, []], 'nothing was sent, nothing taken for seen');
warned.length = 0;

// ---- the archive: every event once, but the private camera's and the one whose file is still written
assert.equal(await inside.actions.run(), 4);
assert.deepEqual(warned, []);
assert.deepEqual(seen(), ['nobody 0', 'not-recorded 0', 'walk-gray 3', 'walk-red 3']);
assert.equal(service.sheets.length, 6);
assert.ok(service.sheets.every(({ width, height }) => width === 1152 && height === 1152));
// the newest first, and the one in red is in every frame of the sheets, cut close enough to be a good part of it
assert.ok(service.sheets.slice(0, 3).every(({ red }) => red.every((share) => share > 0.04 && share < 0.9)), JSON.stringify(service.sheets.slice(0, 3)));
assert.ok(service.sheets.slice(3).every(({ red }) => red.every((share) => share === 0)));
assert.deepEqual(rowsOf('walk-red').map((r) => r.attr), [-2, -3, -4]);
assert.match(await status(), /^Работает \(Tesla T4, Tesla T4\) · просмотрено событий: 4 из 5, отрезков видео: 6$/);
assert.equal(await inside.actions.run(), 0);
assert.equal(service.sheets.length, 6, 'seen once');

// ---- a phrase finds the event and the moment, in the person's language, asked of the service once
{
  const found = await nvr.searchEventsByText('человек в красном идёт', 10, 0.5, 'ru');
  assert.deepEqual(found.map((r) => r.eventId), ['walk-red']);
  assert.ok(found[0].timestamp >= T - 1000 && found[0].timestamp <= T + 10_000 && found[0].score === 1);
  await nvr.searchEventsByText('человек в красном идёт', 10, 0.5, 'ru');
  assert.deepEqual(service.phrases, [{ text: 'человек в красном идёт', language: 'ru' }]);
}

// ---- the service away: said once, the search goes on without waiting for it again, nothing lost
{
  service.status = 503;
  await event('later', 'hall', T + 6000, 'person', 6);
  await inside.actions.run();
  await inside.actions.run();
  assert.equal(warned.filter((m) => m.includes('events are not being added')).length, 1);
  assert.deepEqual(await nvr.searchEventsByText('красный другой'), []);
  const asked = service.phrases.length;
  service.status = 200;
  assert.deepEqual(await nvr.searchEventsByText('красный другой'), [], 'not asked for a minute');
  assert.equal(service.phrases.length, asked);
  assert.equal(await inside.actions.run(), 1);
  assert.ok(seen().includes('later 3'));
  assert.ok((await nvr.searchEventsByText('красный другой', 10, 0.5)).length > 0, 'it answers again: so does the search');
}

// ---- a camera no longer private is seen; a new model sees all again, the vectors of the old one go
{
  keptFrom = { home: [], cloud: ['bedroom'] };
  assert.equal(await inside.actions.run(), 1);
  assert.ok(seen().includes('private 3'));
  service.model = 'vion-video-next';
  assert.equal(await inside.actions.run(), 6);
  assert.deepEqual([...new Set(rowsOf('walk-red').map((r) => r.model))], ['vion-video-next']);
  assert.equal(rowsOf('walk-red').length, 3);
  assert.deepEqual((await nvr.searchEventsByText('красный снова', 10, 0.5)).map((r) => r.eventId).sort(), ['later', 'private', 'walk-red']);
}

// ---- an event deleted takes its pieces along
{
  await nvr.deleteEvents(['walk-red']);
  assert.deepEqual(rowsOf('walk-red'), []);
  assert.ok(!seen().some((row) => row.startsWith('walk-red')));
  assert.deepEqual((await nvr.searchEventsByText('красный снова', 10, 0.5)).map((r) => r.eventId).sort(), ['later', 'private']);
}

// ------------------------------------------------------------------ the pass alone: what may not happen

{
  const archive = Array.from({ length: 120 }, (_, i) => ({ id: `e${i}`, startMs: T - i * 1000, cameraId: i % 2 ? 'yard' : 'nursery' }));
  const done = new Set<string>();
  const sent: string[] = [];
  let kept = { home: [] as string[], cloud: ['nursery'] };
  let settings: { address: string; key: string } = { address: 'https://gpu.example.com', key: 'k' };
  let answer = { status: 200, model: 'vion-video-1' };
  const deps: ActionPassDeps = {
    settings: () => settings,
    kept: async () => kept,
    unseen: (_model, limit, before) => archive.filter((e) => !done.has(e.id) && e.startMs < before).slice(0, limit),
    event: (id) => ({ ...none, id, cameraId: archive.find((e) => e.id === id)!.cameraId, endTime: T }) as never,
    trace: () => many(4, (s) => [one(1, [0.1 + s * 0.05, 0.1, 0.1, 0.3])]) as never,
    sheet: async (cameraId) => (sent.push(cameraId), new Uint8Array([1])),
    file: (event) => void done.add(event.id),
    progress: () => ({ seen: done.size, all: archive.length, pieces: 0 }),
    log: noop,
    rest: async () => undefined,
    service: (address, key) =>
      new ActionService(address, key, (async (url: string, init: { body?: string }) => {
        const sheets = init.body ? (JSON.parse(init.body) as { sheets: string[] }).sheets : [];
        return new Response(JSON.stringify({ model: answer.model, scoreBand: [0, 1], ready: true, vectors: sheets.map(() => (url ? vector(1) : null)) }), { status: answer.status });
      }) as never),
  };
  // the service is outside the home: the nursery is never sent, its events do not stand in the way of the yard's
  const pass = new ActionPass(deps);
  assert.equal(await pass.run(), 60);
  assert.deepEqual([...new Set(sent)], ['yard']);
  // the yard made private while the pass is on it: the next event is not sent any more
  done.clear();
  sent.length = 0;
  let asked = 0;
  deps.kept = async () => (++asked > 5 ? { home: [], cloud: ['nursery', 'yard'] } : kept);
  assert.equal(await pass.run(), 4);
  assert.equal(sent.length, 4);
  // the address changed meanwhile: the pass ends, the pictures do not go on to the one before
  done.clear();
  deps.kept = async () => kept;
  deps.file = (event) => {
    done.add(event.id);
    settings = { address: 'https://other.example.com', key: 'k' };
  };
  assert.equal(await pass.run(), 1);
  // two timers at once are one pass; stopped is stopped
  deps.file = (event) => void done.add(event.id);
  const both = await Promise.all([pass.run(), pass.run()]);
  assert.deepEqual(both.sort((a, b) => a - b), [0, 59]);
  done.clear();
  pass.stop();
  assert.equal(await pass.run(), 0);
  // a recording that cannot be read is passed over, not tried in every pass; a model changed in the middle files nothing
  const other = new ActionPass({ ...deps, sheet: async () => Promise.reject(new Error('broken file')) });
  assert.equal(await other.run(), 0);
  assert.equal(done.size, 0);
  kept = { home: [], cloud: [] };
  const changing = new ActionPass({ ...deps, sheet: async () => ((answer = { ...answer, model: 'vion-video-2' }), new Uint8Array([1])) });
  assert.equal(await changing.run(), 0);
  assert.equal(done.size, 0, 'the vectors of the new model are not filed as of the old');
}

http.close();
console.log('actions.spec: pieces of an event, the archive seen once a model, private cameras kept, a phrase finds the moment — ok');
process.exit(0);
