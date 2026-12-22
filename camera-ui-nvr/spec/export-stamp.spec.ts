// The time and the camera on the picture of an exported clip (src/stamp.ts), and the pauses the estimate tells before
// an export (clipPauses). The text is one line a second with the wall clock of the recording at that place of the
// clip; over a pause left out the time jumps. A clip with it is as long as one without, keeps its sound, and an H.265
// recording is made H.264. The font comes with the plugin, so the ffmpeg of VION writes it without one of the system.
// The chosen events of one download (nvrExportClips) are checked here too: their order, names, size and what is missing.
// Needs ffmpeg with libx264 and libass on PATH (or CAMERAUI_FFMPEG_PATH). Run: npx tsx spec/export-stamp.spec.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { clipPauses, exportClip } from '../src/export.js';
import VionNvr from '../src/index.js';
import { LIBX264 } from '../src/media/transcode.js';
import { stampScript } from '../src/stamp.js';

import type { H264Encoder } from '../src/media/transcode.js';
import type { SegmentRow } from '../src/store.js';

const dir = join(mkdtempSync(join(tmpdir(), 'nvr-stamp-')), "archive of the owner's cameras");
mkdirSync(dir);
const FFMPEG = process.env.CAMERAUI_FFMPEG_PATH ?? 'ffmpeg';
const S = 1_000_000;
const noop = () => undefined;
const zone = (timeZone: string) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
const size = { width: 1280, height: 720 };
const row = (path: string, startSec: number, endSec: number, extra: Partial<SegmentRow> = {}): SegmentRow => ({
  id: 0,
  camera_id: 'cam1',
  role: 'high',
  start_us: Math.round(startSec * S),
  end_us: Math.round(endSec * S),
  path,
  bytes: 1000,
  codec: 'h264',
  codec_string: 'avc1.640015',
  width: 320,
  height: 240,
  video_pid: 256,
  audio_pid: -1,
  keyframes: '[]',
  ...extra,
});
/** The names in the central directory of a ZIP. */
function zipNames(zip: Buffer): string[] {
  const entry = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
  const names: string[] = [];
  for (let i = zip.indexOf(entry); i >= 0; i = zip.indexOf(entry, i + 4)) names.push(zip.subarray(i + 46, i + 46 + zip.readUInt16LE(i + 28)).toString('utf8'));
  return names;
}
const told = (script: string) =>
  script
    .split('\n')
    .filter((line) => line.startsWith('Dialogue:'))
    .map((line) => {
      const [, from, to] = line.split(',');
      return { from, to, text: line.split(',').slice(9).join(',') };
    });

// ------------------------------------------------------------------ what is written when

{
  // starts between two seconds: the first line lasts to the next whole second
  const at = Date.UTC(2026, 11, 22, 15, 59, 14, 400);
  const lines = told(stampScript({ camera: 'Мастерская', zone: zone('Europe/Moscow') }, [{ atSec: 0, startUs: at * 1000, durationSec: 3 }], size));
  assert.deepEqual(lines, [
    { from: '0:00:00.00', to: '0:00:00.60', text: '2026-12-22 18:59:14   Мастерская' },
    { from: '0:00:00.60', to: '0:00:01.60', text: '2026-12-22 18:59:15   Мастерская' },
    { from: '0:00:01.60', to: '0:00:02.60', text: '2026-12-22 18:59:16   Мастерская' },
    { from: '0:00:02.60', to: '0:00:03.00', text: '2026-12-22 18:59:17   Мастерская' },
  ]);

  // over a pause left out of the clip the time jumps, and the second stretch goes on where the first ended in the clip
  const two = told(
    stampScript(
      { camera: 'A', zone: zone('UTC') },
      [
        { atSec: 0, startUs: Date.UTC(2026, 0, 1, 10, 0, 0) * 1000, durationSec: 2 },
        { atSec: 2, startUs: Date.UTC(2026, 0, 1, 10, 5, 0) * 1000, durationSec: 1 },
      ],
      size,
    ),
  );
  assert.deepEqual(
    two.map((line) => `${line.from} ${line.text.slice(11, 19)}`),
    ['0:00:00.00 10:00:00', '0:00:01.00 10:00:01', '0:00:02.00 10:05:00'],
  );

  // the clock goes back an hour in the night: 02:59:59 CEST is followed by 02:00:00 CET
  const back = told(stampScript({ camera: 'A', zone: zone('Europe/Berlin') }, [{ atSec: 0, startUs: Date.UTC(2026, 9, 25, 0, 59, 59) * 1000, durationSec: 2 }], size));
  assert.deepEqual(back.map((line) => line.text.slice(0, 19)), ['2026-10-25 02:59:59', '2026-10-25 02:00:00']);
  // a zone of half an hour, and ten hours into the clip
  const late = told(stampScript({ camera: 'A', zone: zone('Asia/Kolkata') }, [{ atSec: 36_000, startUs: Date.UTC(2026, 0, 1) * 1000, durationSec: 1 }], size));
  assert.deepEqual(late, [{ from: '10:00:00.00', to: '10:00:01.00', text: '2026-01-01 05:30:00   A' }]);

  // a name cannot command the subtitles or end its line, and a long one is made to fit the picture
  const [odd] = told(stampScript({ camera: 'Gate {\\fs90}\n\\N, left', zone: zone('UTC') }, [{ atSec: 0, startUs: 0, durationSec: 1 }], size));
  assert.equal(odd.text, '1970-01-01 00:00:00   Gate (/fs90) /N, left');
  const font = (camera: string, picture: { width: number; height: number }) => Number(/^Style: S,VION Stamp,(\d+),/m.exec(stampScript({ camera }, [], picture))![1]);
  assert.equal(font('Gate', { width: 1920, height: 1080 }), 36);
  assert.equal(font('Gate', { width: 640, height: 360 }), 14, 'never so small it cannot be read');
  assert.ok(font('x'.repeat(80), { width: 360, height: 640 }) * 0.6 * 64 <= 360, 'the longest name on a narrow picture stays inside it');
  assert.equal(font('Gate', { width: 0, height: 0 }), 24, 'a recording that does not know its size');
}

// ------------------------------------------------------------------ the pauses

{
  const pauses = (rows: [number, number][], from: number, to: number) =>
    clipPauses(
      rows.map(([a, b]) => row('x', a, b)),
      from * S,
      to * S,
    ).map((p) => [p.startUs / S, p.endUs / S]);
  assert.deepEqual(pauses([[0, 60], [60.02, 120]], 10, 110), [], 'files back to back');
  assert.deepEqual(pauses([[0, 60], [61.5, 120]], 0, 120), [], 'as short as a stretch bridges');
  assert.deepEqual(pauses([[0, 60], [300, 360]], 10, 350), [[60, 300]]);
  assert.deepEqual(pauses([[100, 160]], 0, 200), [[0, 100], [160, 200]], 'before the first file and after the last');
  assert.deepEqual(pauses([[0, 60], [30, 50], [90, 120]], 0, 120), [[60, 90]], 'a file inside another');
  assert.deepEqual(pauses([], 0, 10), [[0, 10]]);
}

// ------------------------------------------------------------------ the clip ffmpeg makes

function recording(name: string, seconds: number, opts: { sound?: boolean; codec?: string } = {}): string {
  const path = join(dir, name);
  const made = spawnSync(
    FFMPEG,
    [
      ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x2060a0:s=320x240:r=10'],
      opts.sound ? ['-f', 'lavfi', '-i', 'sine=frequency=440', '-c:a', 'aac'] : [],
      ['-t', String(seconds), '-c:v', opts.codec ?? 'libx264', '-g', '10', '-bf', '0', '-pix_fmt', 'yuv420p', '-f', 'mpegts', path],
    ].flat(),
    { encoding: 'utf8' },
  );
  assert.equal(made.status, 0, `ffmpeg could not make a recording: ${made.stderr}`);
  return path;
}

/** The brightness of the bottom left corner (where the text is) and of the top, at a second of the clip. */
function corner(path: string, atSec: number): { corner: string; top: string } {
  const raw = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-ss', String(atSec), '-i', path, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], {
    maxBuffer: 1 << 24,
  });
  assert.equal(raw.status, 0, raw.stderr.toString());
  const part = (fromRow: number, rows: number) => {
    let sum = '';
    for (let y = fromRow; y < fromRow + rows; y++) sum += raw.stdout.subarray(y * 320, y * 320 + 200).toString('hex');
    return sum;
  };
  return { corner: part(210, 22), top: part(4, 22) };
}
const boxes = (path: string) => {
  const file = readFileSync(path).toString('latin1');
  return { h264: file.includes('avc1'), h265: file.includes('hvc1') || file.includes('hev1'), sound: file.includes('mp4a') };
};
const clip = (name: string, segments: SegmentRow[], startSec: number, endSec: number, extra: object = {}) =>
  exportClip({ ffmpegPath: FFMPEG, segments, startUs: startSec * S, endUs: endSec * S, outDir: join(dir, 'clips'), filename: name, ...extra });
const near = (actual: number, expected: number, what: string) => assert.ok(Math.abs(actual - expected) <= 0.3, `${what}: ${actual}, expected ${expected}`);
/** Bright pixels of the text on its dark box: none on the plain picture. */
const written = (at: { corner: string }) => Buffer.from(at.corner, 'hex').some((v) => v > 220);
const stamp = { camera: 'Мастерская', zone: zone('UTC') };

{
  const first = recording('a.ts', 10, { sound: true });
  const second = recording('b.ts', 10, { sound: true });
  const rows = [row(first, 0, 10, { audio_pid: 257 }), row(second, 300, 310, { audio_pid: 257 })];
  const plain = await clip('plain.mp4', rows, 2, 308);
  const dated = await clip('dated.mp4', rows, 2, 308, { stamp });
  near(dated.durationMs / 1000, plain.durationMs / 1000, 'as long as without the text');
  assert.ok(!written(corner(plain.path, 3)), 'nothing is written on a plain export');
  assert.deepEqual(boxes(dated.path), { h264: true, h265: false, sound: true }, 'the sound stays');
  const at = [1.55, 1.75, 3.55, 9.5, 14].map((sec) => corner(dated.path, sec));
  assert.ok(at.every(written), 'the text is there in both stretches');
  assert.equal(at[0].top.length, at[1].top.length);
  assert.notEqual(at[1].corner, at[2].corner, 'the time goes on');
  assert.notEqual(at[2].corner, at[4].corner, 'and is another after the pause');
  assert.deepEqual(readdirSync(join(dir, 'clips')).sort(), ['dated.mp4', 'plain.mp4'], 'neither subtitles nor font are left beside the clips');

  // a timelapse: a picture every two seconds, each with its time
  const lapse = await clip('lapse.mp4', rows, 0, 310, { stamp, timelapseIntervalSec: 2 });
  assert.ok(written(corner(lapse.path, 0.1)), 'a timelapse is dated too');
}
{
  // H.265 is made H.264 for the text; two codecs in one range have it as well
  const old = recording('h264.ts', 5);
  const h265 = recording('h265.ts', 5, { codec: 'libx265' });
  const one = await clip('from-h265.mp4', [row(h265, 0, 5, { codec: 'h265' })], 0, 5, { stamp });
  assert.deepEqual(boxes(one.path), { h264: true, h265: false, sound: false });
  assert.ok(written(corner(one.path, 2)));
  const both = await clip('both.mp4', [row(old, 0, 5), row(h265, 5, 10, { codec: 'h265' })], 0, 10, { stamp });
  assert.ok(written(corner(both.path, 1)) && written(corner(both.path, 8)), 'the text is in both codecs of the range');
}

// ------------------------------------------------------------------ the calls of the dialog

{
  let made: { filePath: string; filename: string } | undefined;
  const api = {
    storagePath: join(dir, 'plugin'),
    on: noop,
    off: noop,
    downloadManager: { createDownload: async (download: { filePath: string; filename: string }) => ((made = download), { url: `/download/${download.filename}` }) },
    coreManager: { assistantAccess: async () => ({ allowed: false }), getFFmpegPath: () => new Promise<string>(noop), getPluginsByInterface: async () => [] },
  };
  mkdirSync(api.storagePath);
  const storage = { values: {}, getValue: async () => undefined, setValue: async () => undefined };
  const nvr = new VionNvr({ log: noop, warn: noop, error: console.error, debug: noop, attention: noop, trace: noop } as never, api as never, storage as never);
  const file = recording('c.ts', 10);
  const now = Math.floor(Date.now() / 1000);
  let rows: SegmentRow[] = [];
  const inside = nvr as unknown as { ffmpegPath: string; store: unknown; h264Encoder: Promise<H264Encoder>; cameras: Map<string, unknown> };
  inside.ffmpegPath = FFMPEG;
  inside.h264Encoder = Promise.resolve(LIBX264);
  // the rows of the store as each check needs them
  inside.store = { segments: (_: string, role: string) => (role === 'high' ? rows : []), located: (seg: SegmentRow) => seg };
  inside.cameras.set('cam1', { device: { id: 'cam1', name: 'Ворота' }, recorders: new Map(), subscriptions: [] });
  assert.equal((await nvr.getNvrFeatures()).exportStamp, true, 'the dialog learns the recorder can do it');

  const ask = (startSec: number, endSec: number) => ({ cameras: ['cam1'], slices: [{ day: '2026-01-01', startUs: startSec * S, endUs: endSec * S }] });
  rows = [row(file, 1000, 1010), row(file, 1100, 1110)];
  const { files } = await nvr.nvrExportEstimate(ask(1000, 1110));
  assert.equal(files[0].missingMs, 90_000);
  assert.deepEqual(files[0].pauses, { count: 1, longest: [{ startUs: 1010 * S, endUs: 1100 * S }] });
  const whole = await nvr.nvrExportEstimate(ask(1001, 1009));
  assert.equal('pauses' in whole.files[0], false, 'a range recorded without a pause says nothing');

  // more pauses than are named: the longest three in time order, all of them counted
  rows = [0, 10, 40, 60, 110, 150].map((at) => row(file, 1000 + at, 1000 + at + 5));
  const many = (await nvr.nvrExportEstimate(ask(1000, 1155))).files[0].pauses!;
  assert.equal(many.count, 5);
  assert.deepEqual(many.longest.map((p) => [p.startUs / S - 1000, p.endUs / S - 1000]), [[15, 40], [65, 110], [115, 150]]);

  // the recording goes on and the range ends tonight: what is not recorded yet is no pause
  rows = [row(file, now - 3600, now - 5)];
  assert.equal((await nvr.nvrExportEstimate(ask(now - 1800, now + 3600))).files[0].pauses, undefined);
  // it stopped twenty minutes ago: that is one, up to a moment ago
  rows = [row(file, now - 3600, now - 1200)];
  const stopped = (await nvr.nvrExportEstimate(ask(now - 1800, now + 3600))).files[0];
  assert.equal(stopped.pauses?.count, 1);
  assert.ok(stopped.missingMs! > 1000_000 && stopped.missingMs! < 1200_000, String(stopped.missingMs));

  rows = [row(file, 1000, 1010)];
  await nvr.nvrExportBatch({ ...ask(1000, 1010), stamp: true, timeZone: 'Europe/Moscow' });
  assert.ok(written(corner(made!.filePath, 4)), 'the batch export writes it when asked');
  await nvr.nvrExportBatch({ ...ask(1000, 1010), timeZone: 'Europe/Moscow' });
  assert.ok(!written(corner(made!.filePath, 4)), 'and only then');

  // chosen events: each its own time of its own camera, in the order they were chosen
  inside.cameras.set('cam2', { device: { id: 'cam2', name: 'Дверь' }, recorders: new Map(), subscriptions: [] });
  const byCamera: Record<string, SegmentRow[]> = { cam1: [row(file, 1000, 1010)], cam2: [row(file, 5000, 5010)] };
  const within = (seg: SegmentRow, fromUs: number, toUs: number) => seg.end_us > fromUs && seg.start_us < toUs;
  inside.store = {
    segments: (camera: string, role: string, fromUs: number, toUs: number) => (role === 'high' ? (byCamera[camera] ?? []).filter((seg) => within(seg, fromUs, toUs)) : []),
    located: (seg: SegmentRow) => seg,
  };
  assert.equal((await nvr.getNvrFeatures()).exportClips, true);
  const piece = (cameraId: string, startSec: number, endSec: number) => ({ cameraId, startUs: startSec * S, endUs: endSec * S });
  const zip = await nvr.nvrExportClips({ clips: [piece('cam2', 5001, 5004), piece('cam1', 1002, 1005), piece('cam1', 9000, 9005), piece('cam1', 1006, 1009)], timeZone: 'UTC' });
  assert.match(zip.filename, /^vion-export_.*\.zip$/);
  assert.deepEqual(zipNames(readFileSync(made!.filePath)), ['01_Дверь_1970-01-01_01-23-21.mp4', '02_Ворота_1970-01-01_00-16-42.mp4', '03_Ворота_1970-01-01_00-16-46.mp4'], 'what was not recorded has no file');
  assert.deepEqual(readdirSync(dirname(made!.filePath)), [basename(made!.filePath)], 'the MP4s are only in the archive');
  // one of them leaves as it is, with the time and the name of its own camera
  const single = await nvr.nvrExportClips({ clips: [piece('cam2', 5001, 5006)], stamp: true, timeZone: 'UTC' });
  assert.equal(single.filename, 'Дверь_1970-01-01_01-23-21.mp4');
  assert.ok(written(corner(made!.filePath, 2)), 'the date is on it when asked');
  await assert.rejects(nvr.nvrExportClips({ clips: [piece('cam1', 9000, 9005)] }), /No recordings/);
  await assert.rejects(nvr.nvrExportClips({ clips: [] }), /Nothing is chosen/);
  // over what a ZIP holds: said before anything is cut, though neither camera alone is over it
  byCamera.cam1 = [{ ...row(file, 1000, 1010), bytes: 2_500_000_000 }];
  byCamera.cam2 = [{ ...row(file, 5000, 5010), bytes: 2_500_000_000 }];
  made = undefined;
  await assert.rejects(nvr.nvrExportClips({ clips: [piece('cam1', 1000, 1010), piece('cam2', 5000, 5010)] }), /too large for a ZIP/);
  assert.equal(made, undefined);
}

console.log('export-stamp.spec: the time and camera on exported video (seconds, pauses, clock changes, names, sizes, H.265, timelapse), pauses in the estimate OK');
process.exit(0);
