// A visit kept as one file (src/recording.ts): the panel's sound written by ffmpeg until stopped, and laid into the
// recorder's clip of the visit by the real ffmpeg: where the sound began, the movie header first (faststart), the
// sound alone when there is no video, the video alone without sound, and a failure that leaves no half file.
// Needs ffmpeg and ffprobe on the PATH (the server has them; the tests that need them say so and stop otherwise).
// Run: npx tsx spec/recording.spec.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { runTests, test } from '../../packages/vion-speech/spec/helpers.js';
import { makeClipFile, makeSmallFile, sha256File, startSound } from '../src/recording.js';

import type { spawn } from 'node:child_process';

const dir = mkdtempSync(join(tmpdir(), 'intercom-recording-'));
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

function ffmpeg(...args: string[]): void {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
}

interface Probed {
  streams: { codec_type: string; codec_name: string; start_time?: string; duration?: string }[];
  format: { duration: string };
}

function probe(file: string): Probed {
  return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,start_time,duration:format=duration', '-of', 'json', file]).toString());
}

/** The top-level boxes of an MP4 in their order. */
function boxes(file: string): string[] {
  const fd = openSync(file, 'r');
  const out: string[] = [];
  try {
    const head = Buffer.alloc(16);
    for (let at = 0; out.length < 20; ) {
      if (readSync(fd, head, 0, 16, at) < 8) break;
      const size = head.readUInt32BE(0) === 1 ? Number(head.readBigUInt64BE(8)) : head.readUInt32BE(0);
      out.push(head.toString('latin1', 4, 8));
      if (!size) break;
      at += size;
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

// the recorder's clip of the visit (10 s, H.264) and the sound heard at the panel (6 s of AAC in ADTS)
const video = join(dir, 'clip.mp4');
const sound = join(dir, 'call.aac');
if (hasFfmpeg) {
  ffmpeg('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '10', '-c:v', 'libx264', '-g', '100', '-pix_fmt', 'yuv420p', video);
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '6', '-c:a', 'aac', '-f', 'adts', sound);
}

test('the sound is laid into the video where it began; the movie header comes first', async () => {
  if (!hasFfmpeg) return console.log('# skipped: no ffmpeg/ffprobe on the PATH');
  const out = join(dir, 'visit.mp4');
  const made = await makeClipFile({ ffmpeg: 'ffmpeg', video: { path: video, durationMs: 10_000 }, sound: { file: sound, offsetMs: 2_000 }, lengthMs: 10_000, out });
  assert.deepEqual([made.video, made.audio, made.seconds, made.error], [true, true, 10, undefined]);
  assert.ok(made.bytes && made.bytes > 1_000, 'its size');
  const p = probe(out);
  const v = p.streams.find((s) => s.codec_type === 'video');
  const a = p.streams.find((s) => s.codec_type === 'audio');
  assert.deepEqual([v?.codec_name, a?.codec_name], ['h264', 'aac'], 'copied, not made anew');
  assert.ok(Math.abs(Number(a?.start_time) - 2) < 0.1, `the sound starts 2 s in (${a?.start_time})`);
  assert.ok(Math.abs(Number(p.format.duration) - 10) < 0.2, `as long as the video (${p.format.duration})`);
  const order = boxes(out);
  assert.ok(order.indexOf('moov') >= 0 && order.indexOf('moov') < order.indexOf('mdat'), `faststart: ${order.join(' ')}`);
  // a sound that goes on past the video (the recorder's margin): the file ends with the video
  const late = join(dir, 'late.mp4');
  await makeClipFile({ ffmpeg: 'ffmpeg', video: { path: video, durationMs: 10_000 }, sound: { file: sound, offsetMs: 7_000 }, lengthMs: 10_000, out: late });
  assert.ok(Math.abs(Number(probe(late).format.duration) - 10) < 0.2, `cut where the video ends (${probe(late).format.duration})`);
});

test('a sound that began before the clip is cut where the clip starts', async () => {
  if (!hasFfmpeg) return console.log('# skipped: no ffmpeg/ffprobe on the PATH');
  const out = join(dir, 'early.mp4');
  const made = await makeClipFile({ ffmpeg: 'ffmpeg', video: { path: video, durationMs: 10_000 }, sound: { file: sound, offsetMs: -1_500 }, lengthMs: 10_000, out });
  assert.deepEqual([made.video, made.audio], [true, true]);
  const a = probe(out).streams.find((s) => s.codec_type === 'audio');
  assert.ok(Number(a?.start_time) < 0.1, `from the clip's start (${a?.start_time})`);
  assert.ok(Math.abs(Number(a?.duration) - 4.5) < 0.2, `the first 1.5 s of the 6 s left out (${a?.duration})`);
});

test('no video: the file is the sound alone; no sound: the video alone', async () => {
  if (!hasFfmpeg) return console.log('# skipped: no ffmpeg/ffprobe on the PATH');
  const voice = join(dir, 'voice.mp4');
  const only = await makeClipFile({ ffmpeg: 'ffmpeg', videoError: 'no video: no recordings', sound: { file: sound, offsetMs: 0 }, lengthMs: 6_000, out: voice });
  assert.deepEqual([only.video, only.audio, only.seconds, only.error], [false, true, 6, 'no video: no recordings']);
  assert.deepEqual(
    probe(voice).streams.map((s) => s.codec_type),
    ['audio'],
  );
  const mute = join(dir, 'mute.mp4');
  const silent = await makeClipFile({ ffmpeg: 'ffmpeg', video: { path: video, durationMs: 10_000 }, lengthMs: 10_000, out: mute });
  assert.deepEqual([silent.video, silent.audio], [true, false]);
  assert.deepEqual(
    probe(mute).streams.map((s) => s.codec_type),
    ['video'],
  );
  // neither: nothing to make, the reason kept
  const none = await makeClipFile({ ffmpeg: 'ffmpeg', videoError: 'no video: the recorder is off', lengthMs: 1_000, out: join(dir, 'none.mp4') });
  assert.deepEqual(none, { video: false, audio: false, error: 'no video: the recorder is off' });
  assert.ok(!existsSync(join(dir, 'none.mp4')));
});

test('ffmpeg fails: no half file is left, and the reason says it', async () => {
  if (!hasFfmpeg) return console.log('# skipped: no ffmpeg/ffprobe on the PATH');
  const broken = join(dir, 'broken.mp4');
  writeFileSync(broken, 'not a video');
  const out = join(dir, 'failed.mp4');
  const made = await makeClipFile({ ffmpeg: 'ffmpeg', video: { path: broken, durationMs: 5_000 }, sound: { file: sound, offsetMs: 0 }, lengthMs: 5_000, out });
  assert.deepEqual([made.video, made.audio], [false, false]);
  assert.match(made.error ?? '', /^the file of the visit: /);
  assert.ok(!existsSync(out), 'no half file');
  // one that wrote part of the file before it failed (a full disk): that part goes too
  const half = join(dir, 'half.mp4');
  const writer = new FakeFfmpeg();
  const failing = (() => {
    setTimeout(() => {
      writeFileSync(half, 'part of a movie');
      writer.stderr.write('No space left on device');
      setTimeout(() => writer.exit(1), 5);
    }, 5);
    return writer;
  }) as unknown as typeof spawn;
  const partly = await makeClipFile({ ffmpeg: 'ffmpeg', video: { path: video, durationMs: 5_000 }, lengthMs: 5_000, out: half, spawnProcess: failing });
  assert.equal(partly.error, 'the file of the visit: No space left on device');
  assert.ok(!existsSync(half), 'the part written is removed');
});

/** A fake ffmpeg: what it was started with, what was written to it, and its end when the test says so. */
class FakeFfmpeg extends EventEmitter {
  args: string[] = [];
  written = '';
  exitCode: number | null = null;
  killed?: string;
  stdin = new PassThrough();
  stderr = new PassThrough();
  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer) => (this.written += chunk.toString()));
    // ffmpeg ends when asked to («q»)
    this.stdin.on('finish', () => setTimeout(() => this.exit(0), 5));
  }
  exit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('close', code);
  }
  kill(signal: string): void {
    this.killed = signal;
    this.exit(1);
  }
}

test('the panel\'s sound is written as AAC in ADTS until stopped, and «q» ends ffmpeg', async () => {
  const fake = new FakeFfmpeg();
  const file = join(dir, 'panel.aac');
  const spawnProcess = ((_cmd: string, args: string[]) => {
    fake.args = args;
    return fake;
  }) as unknown as typeof spawn;
  const recording = startSound('ffmpeg', 'rtsp://127.0.0.1:8554/panel?audio', file, { spawnProcess, now: () => 1234, maxSeconds: 60 });
  assert.equal(recording.startedAt, 1234);
  const at = (flag: string) => fake.args[fake.args.indexOf(flag) + 1];
  assert.deepEqual([at('-i'), at('-c:a'), at('-f'), at('-t'), fake.args.at(-1)], ['rtsp://127.0.0.1:8554/panel?audio', 'aac', 'adts', '60', file]);
  assert.ok(fake.args.includes('-vn'), 'the sound only');
  writeFileSync(file, Buffer.alloc(2048));
  const done = await recording.stop();
  assert.equal(fake.written, 'q', 'asked to finish, not killed');
  assert.equal(fake.killed, undefined);
  assert.deepEqual(done, { bytes: 2048 });

  // nothing came (a panel without sound): no bytes, and what ffmpeg said
  const silent = new FakeFfmpeg();
  const quiet = startSound('ffmpeg', 'rtsp://x', join(dir, 'missing.aac'), { spawnProcess: (() => silent) as unknown as typeof spawn });
  silent.stderr.write('Connection refused');
  await new Promise((resolve) => setTimeout(resolve, 5));
  silent.exit(1);
  assert.deepEqual(await quiet.stop(), { bytes: 0, error: 'Connection refused' });
  assert.equal(silent.written, '', 'not written to an ffmpeg that already ended');
});

test('the small file: at most 1280×720 and about 700 kbit/s, a smaller video not made bigger, the header first', async () => {
  if (!hasFfmpeg) return console.log('# skipped: no ffmpeg/ffprobe on the PATH');
  const big = join(dir, 'big.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=16000', '-t', '6', '-c:v', 'libx264', '-b:v', '6M', '-c:a', 'aac', '-shortest', big);
  const small = join(dir, 'big-small.mp4');
  await makeSmallFile('ffmpeg', big, small);
  const dims = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name,bit_rate', '-of', 'json', small]).toString()).streams[0];
  assert.deepEqual([dims.width, dims.height, dims.codec_name], [1280, 720, 'h264'], 'made to fit 1280×720');
  assert.ok(Number(dims.bit_rate) < 1_000_000, `about 700 kbit/s (${dims.bit_rate})`);
  assert.deepEqual(
    probe(small).streams.map((stream) => stream.codec_type),
    ['video', 'audio'],
  );
  const order = boxes(small);
  assert.ok(order.indexOf('moov') < order.indexOf('mdat'), `faststart: ${order.join(' ')}`);
  assert.ok(!existsSync(`${small}.part`), 'nothing left beside it');
  // a video smaller than the box stays its size; a file of sound alone is made too
  const kept = join(dir, 'clip-small.mp4');
  await makeSmallFile('ffmpeg', video, kept);
  const size = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', kept]).toString()).streams[0];
  assert.deepEqual([size.width, size.height], [320, 240], 'not made bigger');
  const voice = join(dir, 'voice-only.mp4');
  await makeClipFile({ ffmpeg: 'ffmpeg', sound: { file: sound, offsetMs: 0 }, lengthMs: 6_000, out: voice });
  await makeSmallFile('ffmpeg', voice, join(dir, 'voice-only-small.mp4'));
  assert.deepEqual(
    probe(join(dir, 'voice-only-small.mp4')).streams.map((stream) => stream.codec_type),
    ['audio'],
  );
  // ffmpeg fails: no file and no part of one
  const bad = join(dir, 'bad-small.mp4');
  await assert.rejects(makeSmallFile('ffmpeg', join(dir, 'nothing-here.mp4'), bad));
  assert.ok(!existsSync(bad) && !existsSync(`${bad}.part`), 'nothing left');
});

test('the SHA-256 of a file, as the house checks it', async () => {
  const file = join(dir, 'hash.bin');
  const data = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
  writeFileSync(file, data);
  assert.equal(await sha256File(file), createHash('sha256').update(readFileSync(file)).digest('hex'));
  await assert.rejects(sha256File(join(dir, 'no-such-file')));
});

void runTests();
