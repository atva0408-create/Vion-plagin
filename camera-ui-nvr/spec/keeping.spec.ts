// How long each file of the archive stays (src/keeping.ts, the retention of src/index.ts). The video of favourites is
// not deleted by days nor for room while it has room of its own; the better picture goes earlier than the light one,
// only where the light one has the time; a camera can have days of its own, and has them at a start before it is there;
// short of room the file goes first that had the largest part of its days. And an archive with the light stream alone is
// read, played and counted like any other. Real recorder and files; ffmpeg with libx264 on PATH for the last section.
// Run: npx tsx spec/keeping.spec.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import VionNvr from '../src/index.js';
import { Recorder } from '../src/recorder.js';
import { ArchiveSample } from '../src/retention-estimate.js';

import type { Store } from '../src/store.js';
import type { StorageStats, SystemEvent } from '../src/types.js';

const GB = 1024 ** 3;
const DAY = 86_400_000;
const MINUTE = 60_000;
// 1000 GB, half of it free; a file deleted frees `perFile` GB
const disk = { free: 500, perFile: 0 };
fsp.statfs = (async () => ({ blocks: 1000 * 1024, bavail: disk.free * 1024, bsize: 1024 ** 2 })) as unknown as typeof fsp.statfs;
const realRm = fsp.rm;
fsp.rm = (async (path: string, opts?: Parameters<typeof realRm>[1]) => {
  await realRm(path, opts);
  if (String(path).endsWith('.ts')) disk.free += disk.perFile;
}) as typeof realRm;
syncBuiltinESMExports();

const noop = () => undefined;
type Seg = { id: number; path: string; startMs: number; role: string; cam: string };

function plugin(name: string, values: Record<string, unknown>, plan?: number, storagePath = mkdtempSync(join(tmpdir(), `nvr-keeping-${name}-`))) {
  const warnings: string[] = [];
  const api = {
    storagePath,
    on: noop,
    once: noop,
    emit: noop,
    notificationManager: { publish: async () => undefined },
    coreManager: {
      assistantAccess: async () => ({ allowed: false }),
      getFFmpegPath: () => new Promise<string>(noop),
      getPluginsByInterface: async () => [],
      getEntitlements: async () => ({ source: 'cloud', plan: { id: 'x', name: 'X' }, nvr: { maxCameras: 0, retentionDays: plan ?? 0 } }),
    },
    proxy: { createProxy: () => ({}) },
  };
  const logger = { log: noop, warn: (m: string) => warnings.push(m), error: console.error, debug: noop, attention: noop, trace: noop };
  const nvr = new VionNvr(logger as never, api as never, { values, getValue: async () => undefined, setValue: async () => undefined } as never);
  const internals = nvr as unknown as {
    store: Store;
    enforceRetention(): Promise<void>;
    stop(): Promise<void>;
    ready: Promise<void>;
    systemEvents: SystemEvent[];
    paused: boolean;
  };
  const dir = join(storagePath, 'files');
  mkdirSync(dir, { recursive: true });
  const segment = (cam: string, role: string, startMs: number, bytes = 1, lengthMs = MINUTE): Seg => {
    const path = join(dir, `${cam}-${role}-${startMs}.ts`);
    writeFileSync(path, 'x');
    const id = internals.store.addSegment({
      camera_id: cam,
      role,
      start_us: startMs * 1000,
      end_us: (startMs + lengthMs) * 1000,
      path,
      bytes,
      codec: 'h264',
      codec_string: 'avc1.64000d',
      width: role === 'high' ? 1920 : 640,
      height: role === 'high' ? 1080 : 360,
      video_pid: 256,
      audio_pid: -1,
      keyframes: JSON.stringify([[0, startMs * 1000]]),
    });
    return { id, path, startMs, role, cam };
  };
  const event = (id: string, cameraId: string, startTime: number, favorite = false, lengthMs = 5000) =>
    internals.store.upsertEvent({ id, cameraId, startTime, endTime: startTime + lengthMs, lastUpdate: startTime + lengthMs, state: 'ended', triggers: [], types: [], segments: [] } as never, favorite);
  const there = (seg: Seg) => {
    const row = internals.store.segment(seg.id) !== undefined;
    assert.equal(row, existsSync(seg.path), 'a file and its row go together');
    return row;
  };
  const told = () => internals.systemEvents.filter((e) => e.message.startsWith('Место для видео избранного'));
  return { nvr, internals, segment, event, there, told, warnings, storagePath, values };
}

const now = Date.now();
const ago = (days: number) => Math.floor((now - days * DAY) / MINUTE) * MINUTE;

// ------------------------------------------------------------------ favourites keep their video

{
  const { nvr, internals, segment, event, there, values } = plugin('favorite', { retentionDays: 14, favoritesGB: 1 });
  await internals.ready;
  const at = ago(40);
  const [before, during, after] = [-3, 0, 3].map((n) => segment('cam', 'high', at + n * MINUTE, 1000));
  const low = segment('cam', 'low', at, 100);
  const other = segment('door', 'high', at, 1000);
  const recent = segment('cam', 'high', ago(1), 1000);
  event('star', 'cam', at + 20_000, true);
  event('plain', 'cam', at + 3 * MINUTE + 20_000);
  await internals.enforceRetention();
  assert.deepEqual([before, during, after, low, other, recent].map(there), [false, true, false, true, false, true], 'every stream of the minute of the favourite stays, the rest of the day goes');
  assert.deepEqual((await nvr.getCameraEvents(['cam'], { limit: 10, withRecordingInfo: true })).events.map((e) => [e.id, e.hasRecording]), [['star', true]], 'with its event, and the event has a recording');
  // it is no part of what the archive is measured by
  const stats = await nvr.getStorageStats();
  assert.equal(stats.cameras.cam.oldestMs, recent.startMs, 'the archive begins with the recordings, not with a favourite of last month');
  assert.equal(stats.cameras.cam.usedBytes, 2100, 'but it takes its room');
  assert.deepEqual(stats.favorites, { usedGB: 0, limitGB: 1, full: false });
  assert.equal(stats.sampleDays, 1, 'nor does the pace of the recording come from it');
  // no favourite any more: it goes with the next pass
  await nvr.setEventFavorite('star', false);
  await internals.enforceRetention();
  assert.deepEqual([during, low, recent].map(there), [false, false, true]);
  // days made more again: what was kept is a file like any other
  const second = segment('cam', 'high', ago(20), 1000);
  event('star2', 'cam', ago(20) + 1000, true);
  await internals.enforceRetention();
  assert.equal(internals.store.keptBytes().get('cam'), 1000);
  values.retentionDays = 30;
  await internals.enforceRetention();
  assert.equal(internals.store.keptBytes().size, 0);
  assert.ok(there(second));
  // without room for favourites they go as before
  Object.assign(values, { retentionDays: 14, favoritesGB: 0 });
  await internals.enforceRetention();
  assert.equal(there(second), false);
}
{
  // an episode marked keeps the video of all its events
  const { internals, segment, event, there } = plugin('episode', { retentionDays: 14 });
  await internals.ready;
  const at = ago(40);
  const files = ['a', 'b', 'c'].map((cam) => segment(cam, 'high', at));
  for (const cam of ['a', 'b', 'c']) event(`e-${cam}`, cam, at + 1000);
  const members = ['a', 'b'].map((cam) => ({ eventId: `e-${cam}`, cameraId: cam }));
  internals.store.upsertEpisode({ id: 'ep', start_ms: at, end_ms: at + 5000, favorite: 1, data: JSON.stringify({ episode: { id: 'ep', members }, links: [], members }) }, ['e-a', 'e-b']);
  await internals.enforceRetention();
  assert.deepEqual(files.map(there), [true, true, false]);
}
{
  // room for two: what is kept is not given up for a newer favourite; made less, the oldest goes first
  const { nvr, internals, segment, event, there, told, values } = plugin('favorite-room', { retentionDays: 14, favoritesGB: 2 });
  await internals.ready;
  const old = [60, 50].map((days, i) => {
    event(`f${i}`, 'cam', ago(days) + 1000, true);
    return segment('cam', 'high', ago(days), GB);
  });
  await internals.enforceRetention();
  assert.deepEqual(old.map(there), [true, true]);
  assert.equal(told().length, 0);
  const late = [40, 30].map((days, i) => {
    event(`g${i}`, 'cam', ago(days) + 1000, true);
    return segment('cam', 'high', ago(days), GB);
  });
  await internals.enforceRetention();
  await internals.enforceRetention();
  assert.deepEqual([...old, ...late].map(there), [true, true, false, false]);
  assert.equal(told().length, 1, 'told once');
  assert.deepEqual((await nvr.getStorageStats()).favorites, { usedGB: 2, limitGB: 2, full: true });
  values.favoritesGB = 1;
  await internals.enforceRetention();
  assert.deepEqual(old.map(there), [false, true]);
  // half of the quota at most: the archive itself must have room left
  Object.assign(values, { favoritesGB: 100, quotaGB: 3 });
  assert.equal((await nvr.getStorageStats()).favorites!.limitGB, 1.5);
  Object.assign(values, { favoritesGB: 1000, quotaGB: 0 });
  assert.equal((await nvr.getStorageStats()).favorites!.limitGB, 250, 'and a quarter of the disk');
}
{
  // the days of the plan are the most for a favourite too
  const { nvr, internals, segment, event, there } = plugin('plan', { retentionDays: 5 }, 30);
  await internals.ready;
  await nvr.reloadEntitlements();
  const [over, within] = [40, 20].map((days) => {
    event(`f${days}`, 'cam', ago(days) + 1000, true);
    return segment('cam', 'high', ago(days));
  });
  await internals.enforceRetention();
  assert.deepEqual([over, within].map(there), [false, true]);
}

// ------------------------------------------------------------------ the better picture for fewer days

{
  const { nvr, internals, segment, event, there, values } = plugin('full', { retentionDays: 30, fullQualityDays: 7 });
  await internals.ready;
  const both = (cam: string, days: number) => ['high', 'low'].map((role) => segment(cam, role, ago(days)));
  const old = both('yard', 10);
  const young = both('yard', 5);
  const expired = both('yard', 31);
  // the light stream of this minute has a hole: the better one stays
  const alone = segment('yard', 'high', ago(9));
  segment('yard', 'low', ago(9), 1, 20_000);
  const single = segment('gate', 'high', ago(10));
  // files of the two streams do not begin together: covered by two of them
  const shifted = segment('yard', 'high', ago(8));
  segment('yard', 'low', ago(8) - 40_000);
  segment('yard', 'low', ago(8) + 20_000);
  const middle = segment('hall', 'mid', ago(10));
  const top = segment('hall', 'high', ago(10));
  event('star', 'yard', ago(12) + 1000, true);
  const kept = both('yard', 12);
  event('plain', 'yard', ago(10) + 1000);
  await internals.enforceRetention();
  assert.deepEqual(old.map(there), [false, true], 'past a week the light stream alone');
  assert.deepEqual(young.map(there), [true, true]);
  assert.deepEqual(expired.map(there), [false, false]);
  assert.ok(there(alone), 'nothing else has the time: the better picture stays');
  assert.ok(there(single), 'a camera of one stream keeps it');
  assert.equal(there(shifted), false);
  assert.deepEqual([top, middle].map(there), [false, true]);
  assert.deepEqual(kept.map(there), [true, true], 'a favourite keeps its better picture');

  // what is left is an archive like any other: found, listed, read, whichever stream is asked for
  const event10 = (await nvr.getCameraEvents(['yard'], { limit: 10, withRecordingInfo: true })).events.find((e) => e.id === 'plain')!;
  assert.equal(event10.hasRecording, true);
  assert.deepEqual((await nvr.getRecordingSegments('yard', ago(10) - MINUTE, ago(10) + 5 * MINUTE)).map((s) => s.startTime), [ago(10)]);
  const read = nvr as unknown as { readRole(cam: string, role: string, tsUs: number): { role: string }; roleAt(cam: string, tsUs: number): string };
  assert.equal(read.readRole('yard', 'high', (ago(10) + 5000) * 1000).role, 'low');
  assert.equal(read.readRole('yard', 'high', (ago(5) + 5000) * 1000).role, 'high');
  assert.equal(read.roleAt('yard', (ago(10) + 5000) * 1000), 'low');
  assert.equal(read.roleAt('yard', (ago(5) + 5000) * 1000), 'high');

  // the next pass goes on from where this one was: what has no lighter stream is not looked through again
  let looked = 0;
  const covered = internals.store.covered.bind(internals.store);
  internals.store.covered = (...args) => (looked++, covered(...args));
  await internals.enforceRetention();
  // the files at the place itself, and the review of the favourite
  assert.ok(looked <= 6, `${looked} files looked at again`);
  internals.store.covered = covered;
  // no days for it: nothing more goes
  values.fullQualityDays = 0;
  const day8 = both('yard', 8.5);
  await internals.enforceRetention();
  assert.deepEqual(day8.map(there), [true, true]);
}

// ------------------------------------------------------------------ days of a camera alone

const device = (id: string, recordingSettings: Record<string, unknown>) =>
  ({ id, name: id, recordingSettings: { enabled: false, mode: 'continuous', ...recordingSettings }, onPropertyChange: () => ({ subscribe: () => ({ dispose: noop }) }) }) as never;
{
  const settings = { retentionDays: 14 };
  const first = plugin('own', settings);
  await first.internals.ready;
  await first.nvr.onCameraAdded(device('gate', { retentionDays: 60 }));
  await first.nvr.onCameraAdded(device('store', { retentionDays: 3 }));
  await first.nvr.onCameraAdded(device('yard', {}));
  const files = [
    ['gate', 40],
    ['gate', 70],
    ['store', 5],
    ['store', 2],
    ['yard', 20],
    ['yard', 10],
  ].map(([cam, days]) => {
    first.event(`${cam}${days}`, String(cam), ago(Number(days)) + 1000);
    return first.segment(String(cam), 'high', ago(Number(days)));
  });
  await first.internals.enforceRetention();
  assert.deepEqual(files.map(first.there), [true, false, false, true, false, true]);
  const events = (await first.nvr.getCameraEvents([], { limit: 20 })).events.map((e) => e.id).sort();
  assert.deepEqual(events, ['gate40', 'store2', 'yard10'], 'the events with the video of their camera');
  const stats = await first.nvr.getStorageStats();
  assert.deepEqual([stats.cameras.gate.retentionDays, stats.cameras.store.retentionDays, stats.cameras.yard.retentionDays], [60, 3, undefined]);
  // «one stream, kept for the whole period» is said where the better picture would go earlier and has nothing to leave
  const recorders = (first.nvr as unknown as { cameras: Map<string, { recorders: Map<string, unknown> }> }).cameras;
  for (const [id, roles] of [['gate', ['high', 'low']], ['store', ['high']], ['yard', ['high']]] as const) for (const role of roles) recorders.get(id)!.recorders.set(role, { isRecording: false, stop: noop });
  first.values.fullQualityDays = 7;
  const said = (await first.nvr.getStorageStats()).cameras;
  assert.deepEqual(['gate', 'store', 'yard'].map((id) => said[id].oneStream), [undefined, undefined, true]);
  first.values.fullQualityDays = 0;
  for (const camera of recorders.values()) camera.recorders.clear();
  await first.internals.stop();

  // the start: the retention runs before the cameras are there, and must know their days all the same
  const again = plugin('own', settings, undefined, first.storagePath);
  await again.internals.ready;
  await again.internals.enforceRetention();
  assert.ok(first.internals && again.internals.store.segment(files[0].id), 'what the camera keeps longer is there after a restart');
  // like the others again
  await again.nvr.onCameraAdded(device('gate', { retentionDays: 0 }));
  await again.internals.enforceRetention();
  assert.equal(again.internals.store.segment(files[0].id), undefined);
  await again.internals.stop();
}

// ------------------------------------------------------------------ short of room

{
  // 3 % free, 5 wanted, a file is one of them: the camera of 60 days has had a third of them after 20, the other most of
  // its 14 after 10. By age alone the camera to be kept longest lost both its files and the other none
  const { nvr, internals, segment, event, there } = plugin('room', { retentionDays: 14, minFreePercent: 5 });
  await internals.ready;
  await nvr.onCameraAdded(device('gate', { retentionDays: 60 }));
  const long = [20, 19].map((days) => segment('gate', 'high', ago(days), 10 * GB));
  const short = [10, 9, 1].map((days) => segment('yard', 'high', ago(days), 10 * GB));
  event('star', 'yard', ago(9) + 1000, true);
  Object.assign(disk, { free: 30, perFile: 10 });
  await internals.enforceRetention();
  assert.deepEqual(short.map(there), [false, true, true], 'the one near the end of its days first; the favourite after it stays');
  assert.deepEqual(long.map(there), [false, true], 'then one a third through its days, not the one of yesterday');
  Object.assign(disk, { free: 500, perFile: 0 });
}
{
  // the video of favourites is in the quota, and is not what goes
  const { internals, segment, event, there } = plugin('quota', { retentionDays: 90, quotaGB: 4, favoritesGB: 10 });
  await internals.ready;
  const files = [10, 9, 8, 7, 6, 5].map((days) => segment('cam', 'high', ago(days), GB));
  event('f1', 'cam', ago(10) + 1000, true);
  event('f2', 'cam', ago(9) + 1000, true);
  event('f3', 'cam', ago(8) + 1000, true);
  await internals.enforceRetention();
  // two favourites fill their half of the quota, the third goes like the rest until four are left
  assert.deepEqual(files.map(there), [true, true, false, false, true, true]);
  assert.equal(internals.paused, false);
}

// ------------------------------------------------------------------ the forecast

{
  const nowUs = Date.UTC(2026, 11, 22) * 1000;
  const sample = new ArchiveSample(nowUs);
  const dayUs = DAY * 1000;
  // yard 10 GB a day, 8 of them the better picture (gone after 2 days), gate 5 GB a day in one stream
  for (let d = 0; d < 20; d++) {
    sample.add(nowUs - (d + 0.5) * dayUs, (d < 2 ? 10 : 2) * GB, 'yard');
    sample.add(nowUs - (d + 0.5) * dayUs, 5 * GB, 'gate');
  }
  const stats = { diskTotalGB: 1000, diskFreeGB: 500, nvrUsedGB: 100, nvrQuotaGB: 0, retentionDays: 30 } as StorageStats;
  const plan = { fullDays: 2, own: new Map([['gate', 60]]), fullShare: new Map([['yard', 0.8]]), favoritesGB: 10 };
  const forecast = sample.estimate(stats, 5, plan)!;
  assert.equal(forecast.writingGBPerDay, 15, 'the pace of the days that still have both streams');
  assert.equal(forecast.requiredGB, 8 * 2 + 2 * 30 + 5 * 60);
  assert.equal(forecast.archiveRoomGB, 540);
  assert.deepEqual([forecast.archiveDays, forecast.limitedBy], [30, 'retention']);
  const tight = sample.estimate({ ...stats, nvrQuotaGB: 198 }, 5, plan)!;
  assert.deepEqual([tight.archiveDays, tight.limitedBy, tight.shortfallGB], [15, 'quota', 188]);
}

// ------------------------------------------------------------------ played on in the stream that has the time

{
  const dir = mkdtempSync(join(tmpdir(), 'nvr-keeping-play-'));
  const FFMPEG = process.env.CAMERAUI_FFMPEG_PATH ?? 'ffmpeg';
  const { nvr, internals } = plugin('play', { retentionDays: 14 });
  await internals.ready;
  const film = (size: string) => {
    const path = join(dir, `${size}.ts`);
    const source = ['-f', 'lavfi', '-i', `testsrc=size=${size}:rate=10`, '-t', '14', '-c:v', 'libx264', '-g', '10', '-bf', '0', '-f', 'mpegts', path];
    const made = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...source], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    return readFileSync(path);
  };
  const realNow = Date.now;
  const base = Math.floor(realNow() / 1000) * 1000 - 3_600_000;
  const record = async (role: 'high' | 'low', stream: Buffer, atMs: number) => {
    const rec = new Recorder({
      cameraId: 'cam',
      role,
      rtspUrl: 'rtsp://unused',
      ffmpegPath: FFMPEG,
      dir: join(dir, 'cam'),
      store: internals.store,
      mode: 'continuous',
      preBufferSec: 0,
      postBufferSec: 0,
      segmentSec: 600,
      log: noop,
      onStateChange: noop,
      onSegment: noop,
    });
    const size = Math.ceil(stream.length / 188 / 140) * 188;
    try {
      for (let i = 0; i < 140; i++) {
        Date.now = () => atMs + i * 100;
        (rec as unknown as { onData(c: Buffer): void }).onData(Buffer.from(stream.subarray(i * size, (i + 1) * size)));
      }
      await rec.stop();
    } finally {
      Date.now = realNow;
    }
  };
  // the light stream all the time, the better one of the second piece (a favourite) and, after a long hole, of the last
  const light = film('160x120');
  const better = film('320x240');
  for (const n of [0, 1, 2]) await record('low', light, base + n * 14_000);
  await record('high', better, base + 14_000);
  await record('high', better, base + 600_000);
  const play = async (fromMs: number, role: string, untilMs: number) => {
    const seen: string[] = [];
    let last = 0;
    let largest = 0;
    let session = '';
    const playing = nvr.nvrPlayback('cam', fromMs * 1000, true, role, {
      onReady: (p) => {
        session = p.sessionId;
        seen.push(`${p.role} ${p.width}`);
        void nvr.nvrPlaybackCmd(session, { cmd: 'speed', speed: 16 });
      },
      onVideo: (f) => {
        if (last && f.ts > last) largest = Math.max(largest, f.ts - last);
        last = Math.max(last, f.ts);
      },
      onNoData: noop,
    });
    for await (const _ of playing) if (last >= untilMs * 1000) break;
    return { seen, largest: largest / 1_000_000, last: last / 1000 };
  };
  const fromLight = await play(base + 3000, 'high', base + 38_000);
  assert.deepEqual(fromLight.seen, ['low 160', 'high 320', 'low 160'], 'the light stream, the better one while it is there, the light one again');
  assert.ok(fromLight.largest < 3, `nothing is jumped over: ${fromLight.largest} s`);
  const fromBetter = await play(base + 20_000, 'high', base + 38_000);
  assert.deepEqual(fromBetter.seen, ['high 320', 'low 160'], 'not from the favourite to the next day of the better picture');
  assert.ok(fromBetter.largest < 3);
  // a player set to the light stream stays with it
  assert.deepEqual((await play(base + 3000, 'low', base + 38_000)).seen, ['low 160']);
  const scrubbed = await nvr.nvrScrub('cam', (base + 5000) * 1000, false, 'high');
  assert.equal(scrubbed.width, 160);
}

console.log(
  'keeping.spec: favourites keep their video in a room of its own, by the days of the plan at most; the better picture goes earlier where a lighter one stays; days of a camera, at a start too; room is made by the part of its days a file had; the forecast; played on in the stream that has the time — ok',
);
process.exit(0);
