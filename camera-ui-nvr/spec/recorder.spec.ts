// The recorder against a synthetic MPEG-TS, without a camera and without ffmpeg: a keyframe whose picture starts
// after the first TS packet (parameter sets and a long SEI in front of it) is found and indexed where the reader
// looks for it, video without keyframes is reported once, a failing index database neither throws out of the
// stream handler nor rejects unhandled (either one ends the plugin process and with it the recording of every camera)
// and is reported when a broken file loses its index, stop() waits for a file that is still closing, and frames keep
// the spacing of the stream when they arrive late in a burst while a healthy stream is stamped exactly as it was.
// Run: npx tsx spec/recorder.spec.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { nalType, nalUnits, TsDemuxer, withoutForeignLead } from '../src/media/ts-demux.js';
import { lastFrameUs, readFrames, readKeyframe } from '../src/reader.js';
import { ffmpegArgs, probeUrlOf, Recorder, sendsAudio, SOUND_GAP_MS, StreamRetry } from '../src/recorder.js';
import { parseKeyframes, Store } from '../src/store.js';

import type { VideoCodec } from '../src/media/ts-demux.js';

const dir = mkdtempSync(join(tmpdir(), 'nvr-recorder-'));
const noop = () => undefined;

// ---------------------------------------------------------------- a stream

const VIDEO_PID = 0x100;
const PMT_PID = 0x1000;
const TS = 188;

const nal = (...parts: (string | Buffer)[]) => Buffer.concat([Buffer.from([0, 0, 0, 1]), ...parts.map((p) => (typeof p === 'string' ? Buffer.from(p, 'hex') : p))]);
const filler = (bytes: number, value = 0x55) => Buffer.alloc(bytes, value);
/** An SEI of `bytes` of user data: what Hikvision/Dahua send with every frame and x265 with every keyframe. */
const seiBody = (bytes: number) => Buffer.concat([Buffer.from([5, ...Array<number>(Math.floor(bytes / 255)).fill(255), bytes % 255]), filler(bytes, 0xaa), Buffer.from([0x80])]);

// parameter sets of real 320x240 streams (x264, x265); the pictures are filler, the recorder does not decode them
const CODECS = {
  h264: {
    streamType: 0x1b,
    idr: 5,
    header: [nal('09f0'), nal('67f4000b919640507ec044000003000400000300503c50a920'), nal('68ebc3c44844')],
    sei: (bytes: number) => nal('06', seiBody(bytes)),
    key: (mark: number) => nal('65', Buffer.from([mark]), filler(3000)),
    delta: () => Buffer.concat([nal('09f0'), nal('41', filler(400))]),
  },
  h265: {
    streamType: 0x24,
    idr: 19,
    header: [
      nal('460150'),
      nal('40010c01ffff0408000003009e0800000300003c959809'),
      nal('4201010408000003009e0800000300003c90014101e2cb2b349265780b702020004000000300400000030282'),
      nal('4401c172860c4624'),
    ],
    sei: (bytes: number) => nal('4e01', seiBody(bytes)),
    key: (mark: number) => nal('2601', Buffer.from([mark]), filler(3000)),
    delta: () => Buffer.concat([nal('460150'), nal('0201', filler(400))]),
  },
};

function psi(pid: number, section: number[]): Buffer {
  const pkt = Buffer.alloc(TS, 0xff);
  // pointer field 0, then the section; nobody here checks the CRC, four bytes stand in for it
  Buffer.from([0x47, 0x40 | (pid >> 8), pid & 0xff, 0x10, 0x00, ...section, 0, 0, 0, 0]).copy(pkt);
  return pkt;
}
const pat = () => psi(0, [0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00, 0x00, 0x01, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff]);
const pmt = (streamType: number) =>
  psi(PMT_PID, [0x02, 0xb0, 0x12, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0x00, streamType, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0x00]);

/** One access unit as a PES packet with a PTS, cut into TS packets (the last one padded by an adaptation field). */
function pes(pts: number, es: Buffer, counter: { value: number }): Buffer[] {
  const stamp = [0x21 | ((Math.floor(pts / 2 ** 30) & 7) << 1), (pts >>> 22) & 0xff, ((pts >>> 14) & 0xfe) | 1, (pts >>> 7) & 0xff, ((pts << 1) & 0xfe) | 1];
  const data = Buffer.concat([Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, ...stamp]), es]);
  const out: Buffer[] = [];
  for (let at = 0; at < data.length;) {
    const left = data.length - at;
    const pkt = Buffer.alloc(TS, 0xff);
    const head = [0x47, (at === 0 ? 0x40 : 0) | (VIDEO_PID >> 8), VIDEO_PID & 0xff];
    counter.value = (counter.value + 1) & 0x0f;
    let payloadAt = 4;
    if (left < TS - 4) {
      const stuffing = TS - 5 - left;
      Buffer.from([...head, 0x30 | counter.value, stuffing, ...(stuffing > 0 ? [0x00] : [])]).copy(pkt);
      payloadAt = 5 + stuffing;
    } else {
      Buffer.from([...head, 0x10 | counter.value]).copy(pkt);
    }
    data.copy(pkt, payloadAt, at, at + TS - payloadAt);
    at += TS - payloadAt;
    out.push(pkt);
  }
  return out;
}

/**
 * `gops` groups of ten frames at 10 fps. `seiBytes` > 0 puts an SEI of that size between the parameter sets and the
 * picture of every keyframe, which moves the picture out of the first TS packet; `keyframes: false` sends no
 * keyframe at all; `ptsOffset` moves the clock of the stream (ticks of 90 kHz, wrapping at 33 bits like a real one).
 */
function stream(codec: VideoCodec, opts: { gops: number; seiBytes?: number; keyframes?: boolean; firstGop?: number; ptsOffset?: number; h264Aud?: boolean }): Buffer {
  const c = CODECS[codec];
  const counter = { value: 0 };
  const out: Buffer[] = [];
  for (let gop = opts.firstGop ?? 0; gop < (opts.firstGop ?? 0) + opts.gops; gop++) {
    for (let frame = 0; frame < 10; frame++) {
      const pts = (90_000 + (opts.ptsOffset ?? 0) + (gop * 10 + frame) * 9000) % 2 ** 33;
      if (frame === 0) out.push(pat(), pmt(c.streamType));
      const key = frame === 0 && opts.keyframes !== false;
      const es = key ? Buffer.concat([...c.header, ...(opts.seiBytes ? [c.sei(opts.seiBytes)] : []), c.key(gop + 1)]) : c.delta();
      // go2rtc's Xiaomi HEVC transport stream also prefixes each access unit with this AVC delimiter.
      out.push(...pes(pts, opts.h264Aud ? Buffer.concat([nal('09f0'), es]) : es, counter));
    }
  }
  return Buffer.concat(out);
}

// the stream itself is what it claims to be: where the picture of a keyframe starts
for (const codec of ['h264', 'h265'] as const) {
  const firstPacketOfKeyframe = (seiBytes: number) => stream(codec, { gops: 1, seiBytes }).subarray(2 * TS, 3 * TS);
  const hasPicture = (pkt: Buffer) => [...nalUnits(pkt.subarray(4 + 14))].some((n) => nalType(n, codec) === CODECS[codec].idr);
  assert.equal(hasPicture(firstPacketOfKeyframe(0)), true, `${codec}: without an SEI the picture starts in the first TS packet`);
  assert.equal(hasPicture(firstPacketOfKeyframe(200)), false, `${codec}: with a 200-byte SEI the picture starts in a later TS packet`);
}

// ---------------------------------------------------------------- the recorder

interface Logged {
  level: string;
  message: string;
}

function recorder(name: string, opts: { mode?: 'continuous' | 'event'; store?: Store; onState?: (recording: boolean) => void } = {}) {
  const store = opts.store ?? new Store(join(dir, `${name}.db`));
  const logs: Logged[] = [];
  const states: boolean[] = [];
  const rec = new Recorder({
    cameraId: name,
    role: 'high',
    rtspUrl: 'rtsp://unused',
    ffmpegPath: 'ffmpeg',
    dir: join(dir, name),
    store,
    mode: opts.mode ?? 'continuous',
    preBufferSec: 0,
    postBufferSec: 0,
    segmentSec: 60,
    log: (level, message) => logs.push({ level, message }),
    onStateChange: (recording) => {
      states.push(recording);
      opts.onState?.(recording);
    },
    onSegment: noop,
  });
  return { rec, store, logs, states, feed: (chunk: Buffer) => (rec as unknown as { onData(c: Buffer): void }).onData(Buffer.from(chunk)) };
}

// ------------------------------------------- 1. keyframes behind a long header

for (const codec of ['h264', 'h265'] as const) {
  // SEI sizes that put the start code of the picture across the end of the first TS packet: all of it in the first
  // packet with the NAL type in the second, then three, two and one of its bytes, then all of it in the second
  const esInFirstPacket = TS - 4 - 14;
  const pictureAt = (seiBytes: number) => Buffer.concat([...CODECS[codec].header, CODECS[codec].sei(seiBytes)]).length;
  const split = [4, 3, 2, 1, 0].map((before) => esInFirstPacket - before - pictureAt(0));
  assert.deepEqual(
    split.map((seiBytes) => esInFirstPacket - pictureAt(seiBytes)),
    [4, 3, 2, 1, 0],
  );
  for (const seiBytes of [0, 200, 2400, ...split]) {
    const name = `${codec}-sei${seiBytes}`;
    const { rec, store, feed } = recorder(name);
    feed(stream(codec, { gops: 4, seiBytes }));
    await rec.stop();
    const [segment] = store.segments(name, 'high', 0, Number.MAX_SAFE_INTEGER);
    assert.ok(segment, `${name}: nothing was recorded: the keyframes of the stream were not found`);
    const keyframes = parseKeyframes(segment.keyframes);
    assert.equal(keyframes.length, 4, `${name}: every keyframe is in the index`);
    assert.equal(segment.bytes, statSync(segment.path).size, `${name}: the index knows the size of the file`);
    // the index points at the packet the keyframe starts in: the reader finds exactly that picture there
    for (const [i, keyframe] of keyframes.entries()) {
      const frame = await readKeyframe(segment, keyframe);
      const picture = [...nalUnits(frame?.data ?? Buffer.alloc(0))].find((n) => nalType(n, codec) === CODECS[codec].idr);
      assert.equal(picture?.[codec === 'h264' ? 1 : 2], i + 1, `${name}: keyframe ${i + 1} is read back from its index entry`);
    }
    store.close();
  }
}

// Xiaomi HEVC through go2rtc: an AVC access-unit delimiter precedes the actual HEVC NAL units.
for (const seiBytes of [0, 200, 2400]) {
  const name = `xiaomi-hevc-sei${seiBytes}`;
  const { rec, store, feed } = recorder(name);
  feed(stream('h265', { gops: 4, seiBytes, h264Aud: true }));
  await rec.stop();
  const [segment] = store.segments(name, 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.ok(segment, `${name}: HEVC behind an AVC delimiter must still record`);
  const keyframes = parseKeyframes(segment.keyframes);
  assert.equal(keyframes.length, 4, 'every Xiaomi keyframe is indexed');
  for (const [i, keyframe] of keyframes.entries()) {
    const frame = await readKeyframe(segment, keyframe);
    const picture = [...nalUnits(frame?.data ?? Buffer.alloc(0))].find((n) => nalType(n, 'h265') === CODECS.h265.idr);
    assert.equal(picture?.[2], i + 1, 'the recorded keyframe can be read back for playback');
  }
  // what goes to a player: a browser's HEVC decoder (WebCodecs) took the AVC delimiter in front of every access unit
  // and gave no picture and no error, the player of a Xiaomi recording spun for good (2026-10-25)
  let frames = 0;
  for await (const frame of readFrames(segment, keyframes[0])) {
    const [first] = nalUnits(frame.data);
    assert.ok(first && first.length >= 2 && (first[1] & 0x07) !== 0, `${name}: frame ${frames} starts with a HEVC NAL, not ${first?.subarray(0, 2).toString('hex')}`);
    assert.ok([...nalUnits(frame.data)].some((n) => nalType(n, 'h265') < 32), 'the picture of the frame is kept');
    if (frame.keyframe) assert.deepEqual([...nalUnits(frame.data)].map((n) => nalType(n, 'h265')).filter((t) => t >= 32 && t <= 34), [32, 33, 34], 'a keyframe keeps its parameter sets');
    frames++;
  }
  assert.ok(frames >= 4, `${name}: the frames are read (${frames})`);
  store.close();
}
// in H.264 the delimiter is a NAL of its own: kept
const avc = Buffer.from('00000001' + '09f0' + '00000001' + '65888400', 'hex');
assert.equal(withoutForeignLead(avc, 'h264'), avc, 'an H.264 access unit is read as it was recorded');

// the rest runs on a clock the spec moves: the recorder reads the time for its flushes and its warning
const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
const unhandled: unknown[] = [];
process.on('unhandledRejection', (reason) => unhandled.push(reason));

// ------------------------------------------- 2. video without keyframes is said once

{
  const warnings = (logs: Logged[]) => logs.filter((l) => l.level === 'warn' && l.message.includes('keyframe'));
  const blind = recorder('no-keyframes');
  const fine = recorder('with-keyframes');
  for (let second = 0; second < 90; second++) {
    blind.feed(stream('h264', { gops: 1, firstGop: second, keyframes: false }));
    fine.feed(stream('h264', { gops: 1, firstGop: second, seiBytes: 200 }));
    if (second === 29) assert.equal(warnings(blind.logs).length, 0, 'half a minute without a keyframe is not reported yet');
    clock += 1000;
  }
  assert.equal(warnings(blind.logs).length, 1, `video without keyframes is reported, once: ${JSON.stringify(warnings(blind.logs))}`);
  assert.match(warnings(blind.logs)[0].message, /\[no-keyframes\/high\]/);
  assert.equal(blind.rec.isRecording, false);
  assert.equal(warnings(fine.logs).length, 0, 'a stream with keyframes is never reported');
  assert.equal(fine.rec.isRecording, true);
  await blind.rec.stop();
  await fine.rec.stop();
  // the file closed at the 60 s rollover finishes on its own: its index is written before the database goes
  await settle();
  assert.deepEqual(
    fine.logs.filter((l) => l.level === 'error'),
    [],
  );
  assert.equal(fine.store.segments('with-keyframes', 'high', 0, Number.MAX_SAFE_INTEGER).length, 2, 'a minute and a half is two files');
  blind.store.close();
  fine.store.close();
}

// ------------------------------------------- 3. a failing index database

/** A real store whose segment writes can be made to fail the way a full disk makes them fail. */
function breakable(name: string): { store: Store; state: { fail: boolean } } {
  const store = new Store(join(dir, `${name}.db`));
  const state = { fail: false };
  for (const method of ['addSegment', 'updateSegment', 'deleteSegment'] as const) {
    const real = (store[method] as (...args: unknown[]) => unknown).bind(store);
    (store as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
      if (state.fail) throw new Error('database or disk is full');
      return real(...args);
    };
  }
  return { store, state };
}
const indexErrors = (logs: Logged[]) => logs.filter((l) => l.level === 'error' && l.message.includes('index'));
const filesUnder = (path: string): string[] => (existsSync(path) ? readdirSync(path, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : []);

{
  // the periodic flush runs inside the stream handler: it must not throw there, and it catches up when the database is back
  const { store, state } = breakable('flush');
  const { rec, logs, feed } = recorder('flush', { store });
  feed(stream('h264', { gops: 2 }));
  assert.equal(rec.isRecording, true);
  state.fail = true;
  clock += 5000;
  assert.doesNotThrow(() => feed(stream('h264', { gops: 1, firstGop: 2 })), 'a failed index write must not throw out of the stream handler');
  assert.equal(rec.isRecording, true, 'the file keeps recording');
  assert.equal(indexErrors(logs).length, 1, 'the failure is reported');
  clock += 5000;
  feed(stream('h264', { gops: 1, firstGop: 3 }));
  assert.equal(indexErrors(logs).length, 1, 'once, not at every flush');
  assert.equal(parseKeyframes(store.segments('flush', 'high', 0, Number.MAX_SAFE_INTEGER)[0].keyframes).length, 1, 'the row is as old as the last good write');
  state.fail = false;
  clock += 5000;
  feed(stream('h264', { gops: 1, firstGop: 4 }));
  assert.equal(parseKeyframes(store.segments('flush', 'high', 0, Number.MAX_SAFE_INTEGER)[0].keyframes).length, 5, 'the next flush writes everything recorded meanwhile');

  // closing with a failing database: awaited (stop) and not awaited (stream end) alike
  state.fail = true;
  (rec as unknown as { onStreamEnd(reason: string, startedAt: number): void }).onStreamEnd('spec', clock);
  await settle();
  assert.deepEqual(unhandled, [], 'a close nobody awaits must not reject unhandled');
  assert.equal(indexErrors(logs).length, 2, 'the lost index of the file is reported');
  assert.equal(rec.isRecording, false);
  await rec.stop();
  store.close();
}
{
  const { store, state } = breakable('stop');
  const { rec, logs, feed } = recorder('stop', { store });
  feed(stream('h264', { gops: 2 }));
  state.fail = true;
  await assert.doesNotReject(rec.stop(), 'stop() with a failing database');
  assert.equal(indexErrors(logs).length, 1);
  store.close();
}
{
  // whatever else fails in a close nobody awaits is logged, never left as an unhandled rejection
  const { rec, store, logs, feed } = recorder('callback', {
    onState: (recording) => {
      if (!recording) throw new Error('listener failed');
    },
  });
  feed(stream('h264', { gops: 2 }));
  (rec as unknown as { onStreamEnd(reason: string, startedAt: number): void }).onStreamEnd('spec', clock);
  await settle();
  assert.deepEqual(unhandled, []);
  assert.ok(
    logs.some((l) => l.level === 'error' && l.message.includes('listener failed')),
    'the failure is in the log',
  );
  await rec.stop().catch(noop);
  store.close();
}
{
  // a segment that cannot be put into the index leaves no open file behind, and recording starts when the database is back
  const { store, state } = breakable('insert');
  const { rec, logs, feed } = recorder('insert', { store });
  state.fail = true;
  assert.doesNotThrow(() => feed(stream('h264', { gops: 3 })));
  assert.equal(rec.isRecording, false);
  assert.equal(logs.filter((l) => l.level === 'error' && l.message.includes('cannot open a segment')).length, 3, 'every attempt is reported');
  await settle();
  assert.deepEqual(filesUnder(join(dir, 'insert')), [], 'no file stays for a segment that has no row');
  state.fail = false;
  feed(stream('h264', { gops: 2, firstGop: 3 }));
  assert.equal(rec.isRecording, true, 'recording starts at the next keyframe once the database works');
  await rec.stop();
  assert.equal(filesUnder(join(dir, 'insert')).length, 1);
  store.close();
}

{
  // the disk fails under the open file while the database fails too: the lost index of the file is said, once
  const { store, state } = breakable('broken-file');
  const { rec, logs, feed } = recorder('broken-file', { store });
  feed(stream('h264', { gops: 2 }));
  state.fail = true;
  (rec as unknown as { segment: { stream: { destroy(error: Error): void } } }).segment.stream.destroy(new Error('ENOSPC: no space left on device'));
  await settle();
  assert.equal(rec.isRecording, false, 'the broken file is given up');
  assert.equal(logs.filter((l) => l.level === 'error' && l.message.includes('write failed')).length, 1);
  assert.equal(indexErrors(logs).length, 1, `the index that could not be written for the broken file is reported: ${JSON.stringify(logs)}`);
  await rec.stop();
  store.close();
}
{
  // the flush before it has reported the failing database already: one report for the run of failures of a file
  const { store, state } = breakable('broken-file-again');
  const { rec, logs, feed } = recorder('broken-file-again', { store });
  feed(stream('h264', { gops: 2 }));
  state.fail = true;
  clock += 5000;
  feed(stream('h264', { gops: 1, firstGop: 2 }));
  assert.equal(indexErrors(logs).length, 1, 'the failed flush is reported');
  (rec as unknown as { segment: { stream: { destroy(error: Error): void } } }).segment.stream.destroy(new Error('ENOSPC: no space left on device'));
  await settle();
  assert.equal(rec.isRecording, false);
  assert.equal(indexErrors(logs).length, 1, 'and not a second time when the file breaks');
  await rec.stop();
  store.close();
}

// ------------------------------------------- 4. stop() waits for a file that is still closing

{
  const { rec, store, logs, feed } = recorder('rollover');
  const second = (n: number) => {
    feed(stream('h264', { gops: 1, firstGop: n }));
    clock += 1000;
  };
  for (let n = 0; n < 59; n++) second(n);
  // a busy disk: the last bytes of the first file are written 300 ms after it is cut at its length
  const first = (rec as unknown as { segment: { id: number; path: string; stream: { end(done: () => void): void } } }).segment;
  const end = first.stream.end.bind(first.stream);
  first.stream.end = (done) => void setTimeout(() => end(done), 300);
  for (let n = 59; n < 62; n++) second(n);
  assert.notEqual(rec.liveSegmentId, first.id, 'the first file was cut after a minute');
  await rec.stop();
  // the plugin closes the database as soon as its recorders have stopped
  const row = store.segment(first.id)!;
  assert.equal(parseKeyframes(row.keyframes).length, 60, 'stop() waited for the file that was still closing: its index is complete');
  assert.equal(row.bytes, statSync(first.path).size, 'with the size of the file');
  store.close();
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(
    logs.filter((l) => l.level === 'error'),
    [],
    'nothing is written to the index after the database was closed',
  );
  assert.deepEqual(unhandled, []);
}

// ------------------------------------------- 5. the time of a frame

const US = 1_000_000;
/** The time the index has for every keyframe of a camera, in microseconds after `t0` (a clock value in ms), in the order recorded. */
const keyframeTimes = (store: Store, camera: string, t0: number) =>
  store
    .segments(camera, 'high', 0, Number.MAX_SAFE_INTEGER)
    .flatMap((segment) => parseKeyframes(segment.keyframes))
    .map((keyframe) => keyframe.tsUs - t0 * 1000);
/** Records a stream of one-second GOPs: GOP `n` is fed when the clock is `t0 + arrival(n)` ms. */
async function timesOf(name: string, gops: number, arrival: (n: number) => number, ptsOffset: (n: number) => number = () => 0): Promise<number[]> {
  const t0 = clock;
  const { rec, store, feed } = recorder(name);
  for (let n = 0; n < gops; n++) {
    clock = t0 + arrival(n);
    feed(stream('h264', { gops: 1, firstGop: n, ptsOffset: ptsOffset(n) }));
  }
  await rec.stop();
  const times = keyframeTimes(store, name, t0);
  store.close();
  clock = t0 + arrival(gops - 1) + 1000;
  return times;
}
const seconds = (count: number, from = 0) => Array.from({ length: count }, (_, n) => (from + n) * US);

// 5a. what does not change: every case here is stamped by the recorder exactly as it was before frames kept their
// spacing over a stall, to the microsecond
{
  // a healthy stream: a second of video every second, some of it up to three seconds late
  const lateMs = [0, 300, 1200, 2100, 3000, 2000, 1000, 0, 800, 1700, 2600, 1600];
  assert.deepEqual(await timesOf('time-healthy', 12, (n) => n * 1000 + lateMs[n]), seconds(12), 'a frame is stamped by the arrival of the first one plus the clock of the stream');
  // the 33-bit clock of the stream wraps around (every 26.5 hours): nothing to see in the times
  assert.deepEqual(await timesOf('time-wrap', 12, (n) => n * 1000, () => 2 ** 33 - 4 * 90_000), seconds(12), 'over the wrap of the PTS');
  // the camera restarts its clock, forward or back by two hours: the new clock starts at the moment its first frame arrives
  const restarted = (n: number) => (n < 5 ? 2 * 3600 * 90_000 : 0);
  assert.deepEqual(await timesOf('time-pts-back', 10, (n) => n * 1000, restarted), seconds(10), 'the PTS jumps back');
  assert.deepEqual(await timesOf('time-pts-forward', 10, (n) => n * 1000, (n) => 2 * 3600 * 90_000 - restarted(n)), seconds(10), 'the PTS jumps forward');
  // eight seconds of video come at once when the connection is made (the cache of the restreamer), the rest as it
  // is filmed: a frame more than 5 s ahead of the wall clock takes the wall clock, and the stream goes on from there
  assert.deepEqual(
    await timesOf('time-cache', 12, (n) => Math.max(0, n - 7) * 1000),
    [...seconds(6), ...seconds(6).map((us) => us + 900_000)],
    'video ahead of the wall clock',
  );
  // the clock of the server is set back by an hour: the next frame takes the new time
  assert.deepEqual(await timesOf('time-clock-back', 10, (n) => (n < 5 ? n * 1000 : n * 1000 - 3600_000)), [...seconds(5), ...seconds(5, 5).map((us) => us - 3600 * US)], 'the wall clock set back');
}
{
  // fourteen hours of one connection, a keyframe every 4.9 s: longer than half of what 33 bits of PTS can tell apart
  const t0 = clock;
  const { rec, store, feed } = recorder('time-day', { mode: 'event' });
  const counter = { value: 0 };
  const stepTicks = 441_000;
  const picture = Buffer.concat([...CODECS.h264.header, nal('65', filler(40))]);
  const wrong: string[] = [];
  for (let n = 0; n < 10_300 && wrong.length < 3; n++) {
    clock = t0 + n * 4900;
    feed(Buffer.concat([pat(), pmt(CODECS.h264.streamType), ...pes(90_000 + n * stepTicks, picture, counter)]));
    const tsUs = (rec as unknown as { gop?: { tsUs: number } }).gop?.tsUs;
    if (tsUs !== clock * 1000) wrong.push(`keyframe ${n} (${((n * 4.9) / 3600).toFixed(2)} h): ${tsUs === undefined ? 'none' : (tsUs - clock * 1000) / US} s off`);
  }
  assert.deepEqual(wrong, [], 'every keyframe of a long connection has the time of its arrival');
  await rec.stop();
  store.close();
  clock = t0 + 15 * 3600_000;
}

// 5b. what changes: frames that arrive late keep the spacing the camera gave them
{
  // the process is busy for 30 s (a statistics query, a re-index): what the camera sent meanwhile waits in the socket
  // and comes at once, with the second that is filmed just then; after that the stream is on time again
  const stalled = await timesOf('time-stall', 45, (n) => (n < 5 ? n : Math.max(n, 35)) * 1000);
  assert.deepEqual(stalled, seconds(45), 'video that waited through a stall is stamped by the clock of the stream, not moved by the length of the stall');
}
{
  // two stalls with a part of the waiting video read between them, 30 s and 60 s: no frame of it is on time for
  // more than a minute, and still it is a stall, not a camera clock that runs slow
  const arrival = (n: number) => (n < 5 ? n : n < 10 ? 35 : Math.max(n, 95)) * 1000;
  assert.deepEqual(await timesOf('time-stalls', 100, arrival), seconds(100), 'two stalls in a row move nothing either');
}
{
  // the clock of the camera runs 5 % slow: a second of its video takes 1.05 s. The recorded time falls behind the
  // wall clock; once every frame has been more than 5 s late for a minute it is brought back by the smallest lag
  const slow = await timesOf('time-drift', 240, (n) => n * 1050);
  const lags = slow.map((us, n) => n * 1_050_000 - us);
  assert.ok(Math.max(...lags) <= 9 * US, `the recorded time stays near the wall clock: at most ${Math.max(...lags) / US} s behind`);
  const steps = slow.slice(1).map((us, i) => us - slow[i]);
  const corrected = steps.flatMap((step, i) => (step === US ? [] : [{ keyframe: i + 1, step }]));
  assert.deepEqual(corrected, [{ keyframe: 177, step: 6_050_000 }], 'one correction, after a minute of frames more than 5 s late, by the smallest lag of that minute');
  assert.equal(lags[177], 3_800_000);
}
{
  // the clock of the server is set forward by an hour (the first time sync after a start without one): every frame
  // is an hour late from then on, which is not a stall, and the recorded time follows within a minute
  const set = await timesOf('time-clock-forward', 80, (n) => (n < 5 ? n * 1000 : n * 1000 + 3600_000));
  assert.deepEqual(set.slice(0, 65), seconds(65), 'for a minute the frames keep the clock they were anchored to');
  assert.deepEqual(set.slice(65), seconds(15, 65).map((us) => us + 3600 * US - 900_000), 'then the new time, to the frame that is least late');
}

{
  const skip = (n: number) => (n < 5 ? 0 : 6 * 90_000);
  const late = await timesOf('time-skip-late', 45, (n) => (n < 5 ? n : Math.max(40, n + 6)) * 1000, skip);
  assert.deepEqual(late, [...seconds(5), ...seconds(40, 11)], 'a delayed forward skip preserves the source gap without adding the whole stall');
  const burst = await timesOf('time-skip-burst', 10, (n) => (n < 5 ? n : n - 1) * 1000, skip);
  assert.ok(burst[5] > 4_900_000 && burst[5] < 5 * US, 'the skip cannot rewind the index behind the previous picture');
  assert.equal(burst[6] - burst[5], US, 'spacing resumes after the correction');
}
Date.now = realNow;

// ------------------------------------------- 9. sound on: where the stream comes from

{
  const ts = 'https://127.0.0.1:2000/api/stream.ts?src=cam+a&video=all';
  const probe = new URL(probeUrlOf(ts)!);
  assert.equal(probe.pathname, '/api/streams');
  assert.equal(probe.searchParams.get('src'), 'cam a');
  assert.equal(probe.searchParams.get('audio'), 'all');
  assert.equal(probeUrlOf('rtsp://127.0.0.1:2001/cam'), undefined, 'not go2rtc MPEG-TS: nothing to ask');

  // what go2rtc answered for the bench's cameras: a Xiaomi sends Opus and has a talk channel, a Dahua sends no sound
  assert.equal(sendsAudio({ producers: [{ medias: ['video, recvonly, H265', 'audio, recvonly, OPUS/48000/2', 'audio, sendonly, OPUS/48000/2'] }] }), true);
  assert.equal(sendsAudio({ producers: [{ medias: ['video, recvonly, H264'] }, {}] }), false);
  assert.equal(sendsAudio({ producers: [{ medias: ['video, recvonly, H264', 'audio, sendonly, PCMA/8000'] }] }), false, 'a talk channel is no sound of the camera');
  for (const nothing of [undefined, null, 'x', { producers: 'x' }]) assert.equal(sendsAudio(nothing), false);

  const both = ffmpegArgs({ rtspUrl: 'rtsp://r', tsUrl: ts, audioUrl: 'rtsp://a?audio', audio: true }, true);
  assert.deepEqual(both.filter((_, i) => both[i - 1] === '-i'), [ts, 'rtsp://a?audio'], 'the video of the MPEG-TS, the sound of RTSP');
  assert.deepEqual(both.filter((_, i) => both[i - 1] === '-analyzeduration'), ['500000', '500000']);
  assert.equal(both[both.indexOf('-max_interleave_delta') + 1], '1000000');
  assert.ok(both.join(' ').includes('-map 0:v:0 -map 1:a:0? -c:v copy -c:a aac'), both.join(' '));
  const plain = ffmpegArgs({ rtspUrl: 'rtsp://r', audio: false }, false);
  assert.ok(plain.join(' ').includes('-i rtsp://r -map 0:v:0 -c copy -an'), plain.join(' '));
}
{
  // a go2rtc of three cameras: one with sound, one without, one whose probe fails
  const seen: string[] = [];
  /** what each camera's MPEG-TS was asked with: the kinds of media the request names */
  const kinds = new Map<string, string>();
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const src = url.searchParams.get('src') ?? '';
    seen.push(`${url.pathname} ${src}`);
    if (url.pathname === '/api/stream.ts') kinds.set(src, ['video', 'audio'].filter((kind) => url.searchParams.has(kind)).join('+'));
    if (url.pathname === '/api/streams') {
      if (src === 'broken') {
        res.writeHead(500).end();
        return;
      }
      const medias = src === 'xiaomi' || (src === 'late' && lateAudio) ? ['video, recvonly, H265', 'audio, recvonly, OPUS/48000/2'] : ['video, recvonly, H264'];
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ producers: [{ medias }] }));
      return;
    }
    // a camera go2rtc cannot reach: its stream answers 500
    if (src === 'down') {
      res.writeHead(500).end();
      return;
    }
    // the MPEG-TS stays open, as go2rtc's does
    res.writeHead(200, { 'content-type': 'video/mp2t' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const waitFor = async (what: () => boolean) => {
    for (let i = 0; i < 60 && !what(); i++) await new Promise((r) => setTimeout(r, 50));
    return what();
  };
  const start = (name: string, audio: boolean) => {
    const logs: Logged[] = [];
    const rec = new Recorder({
      cameraId: name,
      role: 'high',
      rtspUrl: `rtsp://127.0.0.1:1/${name}`,
      tsUrl: `http://127.0.0.1:${port}/api/stream.ts?src=${name}&video=all`,
      audioUrl: audio ? `rtsp://127.0.0.1:1/${name}?audio` : undefined,
      audio,
      // no ffmpeg here: starting it is seen as its failure to start
      ffmpegPath: join(dir, 'no-ffmpeg'),
      dir: join(dir, `sound-${name}`),
      store: new Store(join(dir, `sound-${name}.db`)),
      mode: 'continuous',
      preBufferSec: 0,
      postBufferSec: 0,
      segmentSec: 60,
      log: (level, message) => logs.push({ level, message }),
      onStateChange: noop,
      onSegment: noop,
    });
    rec.start();
    return { rec, logs, ffmpeg: () => logs.some((l) => l.message.includes('ffmpeg')) };
  };

  // go2rtc can first report a camera without a microphone while it is still starting.
  // Exercise the real asynchronous probe. A missing encoder must leave the video reader intact.
  let lateAudio = false;
  const late = start('late', true);
  assert.ok(await waitFor(() => seen.includes('/api/stream.ts late')));
  const monitor = late.rec as unknown as {
    httpAbort?: AbortController;
    restartTimer?: NodeJS.Timeout;
    videoMs?: number;
    lastCheckMs: number;
    checkStream(startedAt: number): void;
    onData(data: Buffer): void;
  };
  monitor.onData(stream('h264', { gops: 2 }));
  const original = monitor.httpAbort;
  lateAudio = true;
  monitor.checkStream(Date.now() - 40_000);
  monitor.checkStream(Date.now() - 40_000);
  assert.ok(await waitFor(() => late.logs.some((l) => l.message.includes('audio recovery failed'))));
  assert.equal(seen.filter((s) => s === '/api/streams late').length, 2, 'one recovery probe in flight');
  assert.equal(monitor.httpAbort, original);
  assert.equal(original?.signal.aborted, false, 'no hole on an encoder failure');
  monitor.checkStream(Date.now() - 40_000);
  assert.equal(seen.filter((s) => s === '/api/streams late').length, 2, 'retry is bounded');
  const started = Date.now() - 90_000;
  monitor.videoMs = Date.now() - 45_000;
  monitor.lastCheckMs = Date.now() - 35_000;
  monitor.checkStream(started);
  assert.equal(original?.signal.aborted, false, 'a late timer must let queued video through');
  monitor.onData(stream('h264', { gops: 2 }));
  monitor.checkStream(started);
  assert.equal(original?.signal.aborted, false, 'a reader that caught up stays connected');
  monitor.videoMs = Date.now() - 21_000;
  monitor.lastCheckMs = Date.now() - 18_000;
  monitor.checkStream(started);
  assert.equal(original?.signal.aborted, false, 'a different stall gets its own chance to drain');
  monitor.lastCheckMs = Date.now() - 9000;
  monitor.checkStream(started);
  assert.equal(original?.signal.aborted, true, 'a stream with no video cannot occupy the recorder indefinitely');
  assert.ok(monitor.restartTimer);
  await late.rec.stop();
  assert.equal(monitor.restartTimer, undefined);

  // without sound in the stream the MPEG-TS is read as without the setting: no ffmpeg (a Dahua with sound on recorded
  // nothing through ffmpeg's copy before)
  const dahua = start('dahua', true);
  assert.ok(await waitFor(() => seen.includes('/api/stream.ts dahua')), seen.join(', '));
  assert.ok(seen.includes('/api/streams dahua'), 'go2rtc was asked first');
  assert.equal(dahua.ffmpeg(), false);
  // with sound ffmpeg takes the MPEG-TS and the sound; the recorder itself does not read the MPEG-TS
  const xiaomi = start('xiaomi', true);
  assert.ok(await waitFor(xiaomi.ffmpeg), JSON.stringify(xiaomi.logs));
  assert.ok(!seen.includes('/api/stream.ts xiaomi'), seen.join(', '));
  // go2rtc does not say (it did not answer in time, the camera was still connecting): the MPEG-TS is recorded, with
  // the sound go2rtc puts in it. The sound is asked for by name: go2rtc gives a reader that names the video alone the
  // video alone (so that nothing makes AAC for a reader that drops it), and this recording would be silent, unsaid
  const broken = start('broken', true);
  assert.ok(await waitFor(() => seen.includes('/api/stream.ts broken')), seen.join(', '));
  assert.equal(broken.ffmpeg(), false);
  assert.equal(kinds.get('broken'), 'video+audio');
  assert.equal(kinds.get('dahua'), 'video+audio', 'the same when go2rtc saw no sound: a sound that comes later is recorded');
  // sound off: no question at all, and the video alone
  const quiet = start('quiet', false);
  assert.ok(await waitFor(() => seen.includes('/api/stream.ts quiet')));
  assert.ok(!seen.includes('/api/streams quiet'));
  assert.equal(kinds.get('quiet'), 'video');

  // the stream of a camera that does not answer: its first end is a warning, the try 2 s later only a debug line
  const down = start('down', false);
  for (let i = 0; i < 80 && down.logs.filter((l) => l.message.includes('stream ended')).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  const ended = down.logs.filter((l) => l.message.includes('stream ended'));
  assert.deepEqual(
    ended.slice(0, 2).map((l) => l.level),
    ['warn', 'debug'],
    JSON.stringify(down.logs),
  );
  // A new address should not wait out the failed one's timer (up to a minute).
  const active = (down.rec as unknown as { restartTimer?: NodeJS.Timeout; httpAbort?: AbortController });
  assert.ok(active.restartTimer);
  down.rec.update({ tsUrl: `http://127.0.0.1:${port}/api/stream.ts?src=recovered&video=all` });
  assert.equal(!!active.restartTimer, false, 'the old retry was cancelled immediately');
  assert.ok(await waitFor(() => seen.includes('/api/stream.ts recovered')));
  const reading = active.httpAbort;
  down.rec.start();
  assert.equal(active.httpAbort, reading, 'repeating start keeps the only stream');
  const stopping = down.rec.stop();
  down.rec.start();
  await stopping;
  assert.ok(await waitFor(() => seen.filter((s) => s === '/api/stream.ts recovered').length === 2));
  assert.equal(active.restartTimer, undefined, 'late close of the old reader cannot restart the new one');
  assert.equal(down.logs.filter((l) => l.message.includes('stream ended')).length, 2);
  await down.rec.stop();
  down.rec.update({ tsUrl: `http://127.0.0.1:${port}/api/stream.ts?src=paused&video=all` });
  assert.equal(active.httpAbort, undefined, 'a paused recorder stays paused');
  await Promise.all([dahua, xiaomi, broken, quiet].map((r) => r.rec.stop()));
  server.closeAllConnections();
  server.close();
}

// ------------------------------------------------------------------ the source changes while go2rtc is asked
{
  // With sound on the recorder asks go2rtc whether the camera sends any (up to 15 s) before it starts. A new address
  // of the stream came meanwhile (the camera's sources changed): there was no stream for update() to end, so nothing
  // started one again, and the start that was waiting gave up as out of date. The recorder stood for good.
  const seen: string[] = [];
  let answer: (() => void) | undefined;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    const src = url.searchParams.get('src') ?? '';
    seen.push(`${url.pathname} ${src}`);
    if (url.pathname === '/api/streams') {
      const send = () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ producers: [{ medias: ['video, recvonly, H264'] }] }));
      // the first question hangs until the spec lets it answer
      if (src === 'before') answer = send;
      else send();
      return;
    }
    res.writeHead(200, { 'content-type': 'video/mp2t' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const tsUrl = (src: string) => `http://127.0.0.1:${port}/api/stream.ts?src=${src}&video=all`;
  const waitFor = async (what: () => boolean) => {
    for (let i = 0; i < 60 && !what(); i++) await new Promise((r) => setTimeout(r, 50));
    return what();
  };
  const rec = new Recorder({
    cameraId: 'moved',
    role: 'high',
    rtspUrl: 'rtsp://127.0.0.1:1/before',
    tsUrl: tsUrl('before'),
    audioUrl: 'rtsp://127.0.0.1:1/before?audio',
    audio: true,
    ffmpegPath: join(dir, 'no-ffmpeg'),
    dir: join(dir, 'moved'),
    store: new Store(join(dir, 'moved.db')),
    mode: 'continuous',
    preBufferSec: 0,
    postBufferSec: 0,
    segmentSec: 60,
    log: noop,
    onStateChange: noop,
    onSegment: noop,
  });
  rec.start();
  assert.ok(await waitFor(() => answer !== undefined), 'go2rtc is asked');
  // what syncRecorders sends when the sources of the camera change
  rec.update({ rtspUrl: 'rtsp://127.0.0.1:1/after', tsUrl: tsUrl('after'), audioUrl: 'rtsp://127.0.0.1:1/after?audio', audio: true });
  assert.ok(await waitFor(() => seen.includes('/api/stream.ts after')), `the stream is read from its new address: ${seen.join(', ')}`);
  answer!();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(seen.filter((s) => s === '/api/stream.ts after').length, 1);
  assert.ok(seen.includes('/api/streams after'), 'go2rtc is asked about the new one');
  assert.ok(!seen.includes('/api/stream.ts before'), 'and the old address is not read');
  await rec.stop();
  server.closeAllConnections();
  server.close();
}

// ------------------------------------------------------------------ what restarts a recorder with sound
{
  // At every start the plugin hands the ffmpeg the host found to its recorders (update({ ffmpegPath })). An update that
  // did not name the address of the sound was read as the sound switched off: every recorder with sound was restarted
  // a moment after each start, its file cut and its pre-buffer lost.
  const rec = new Recorder({
    cameraId: 'restart',
    role: 'high',
    rtspUrl: 'rtsp://127.0.0.1:1/cam',
    tsUrl: 'http://127.0.0.1:1/api/stream.ts?src=cam&video=all',
    audioUrl: 'rtsp://127.0.0.1:1/cam?audio',
    audio: true,
    ffmpegPath: 'ffmpeg',
    dir: join(dir, 'restart'),
    store: new Store(join(dir, 'restart.db')),
    mode: 'continuous',
    preBufferSec: 0,
    postBufferSec: 0,
    segmentSec: 60,
    log: noop,
    onStateChange: noop,
    onSegment: noop,
  });
  // the stream that runs: an ffmpeg (sound) and a reading of the MPEG-TS, as the recorder holds them
  const kills: string[] = [];
  const internals = rec as unknown as { proc?: { kill(signal: string): void }; httpAbort?: AbortController; spawn(): void };
  internals.spawn = noop;
  const running = () => {
    internals.proc = { kill: (signal) => kills.push(signal) };
    internals.httpAbort = new AbortController();
    return internals.httpAbort;
  };
  let reading = running();
  rec.update({ ffmpegPath: '/usr/lib/camera.ui/ffmpeg' });
  assert.deepEqual(kills, [], 'the ffmpeg the host found restarts nothing');
  assert.equal(reading.signal.aborted, false);
  // what syncRecorders sends when nothing changed
  rec.update({ rtspUrl: 'rtsp://127.0.0.1:1/cam', tsUrl: 'http://127.0.0.1:1/api/stream.ts?src=cam&video=all', audioUrl: 'rtsp://127.0.0.1:1/cam?audio', audio: true, segmentSec: 30 });
  assert.deepEqual(kills, [], 'the same sources restart nothing');
  // the sound switched off: the address of the sound is given as undefined (with `audio: false`, which restarts it too)
  rec.update({ audioUrl: undefined });
  assert.deepEqual(kills, ['SIGKILL'], 'the address of the sound gone restarts the stream');
  assert.equal(reading.signal.aborted, true);
  // and on again with another address
  reading = running();
  rec.update({ audioUrl: 'rtsp://127.0.0.1:1/cam?audio=2' });
  assert.deepEqual(kills, ['SIGKILL', 'SIGKILL'], 'another address of the sound restarts it');
  assert.equal(reading.signal.aborted, true);
  reading = running();
  rec.update({ tsUrl: undefined });
  assert.equal(reading.signal.aborted, true, 'removing the MPEG-TS source switches to RTSP');
  internals.proc = undefined;
  internals.httpAbort = undefined;
  await rec.stop();
}

// ------------------------------------------------------------------ a camera that does not answer
{
  // VION Sensor 89C0, unreachable all night: a warning every minute (177 a night, each one an event of the system
  // panel). The first end is told, then once that it goes on quietly, and when it answers again
  const retry = new StreamRetry('[sensor/high]');
  let now = Date.parse('2026-10-16T01:00:00Z');
  const ends: { delayMs: number; level: string; message: string }[] = [];
  for (let i = 0; i < 12; i++) {
    const end = retry.ended('HTTP 500', 50, now);
    ends.push(end);
    now += end.delayMs + 50;
  }
  assert.deepEqual(ends.map((e) => e.delayMs), [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000, 60000, 60000, 60000, 60000], 'the pause grows to a minute and stays there');
  assert.deepEqual(ends.map((e) => e.level), ['warn', 'debug', 'debug', 'debug', 'debug', 'warn', 'debug', 'debug', 'debug', 'debug', 'debug', 'debug']);
  assert.match(ends[0].message, /\[sensor\/high\] stream ended \(HTTP 500\); retrying in 2s/);
  assert.match(ends[5].message, /does not answer since .*\(HTTP 500\).*quietly until it answers/);
  assert.equal(retry.data(now), '[sensor/high] answers again after 8 min', 'said once it was said not to answer');
  assert.equal(retry.data(now + 1000), undefined, 'and not at every chunk');
  // answering again starts the count anew: a later outage is told again
  const again = retry.ended('stream closed', 120_000, now + 120_000);
  assert.deepEqual([again.level, again.delayMs], ['warn', 2000]);

  // a stream that drops now and then and comes back at once: nothing said beyond the end itself
  const flaky = new StreamRetry('[door/low]');
  assert.equal(flaky.ended('no data for 20s', 3_600_000, now).level, 'warn');
  assert.equal(flaky.data(now + 3000), undefined);
  assert.equal(flaky.ended('no data for 20s', 3_600_000, now + 7_200_000).level, 'warn', 'each end after a long run is told');
}

// ------------------------------------------------------------------ a camera that comes and goes
{
  // the door panel on a poor network (2026-12-28, 22:45 to 00:18): half a minute of video, then silence, again and
  // again. After each silence the recorder waited a whole minute, and 72 events kept next to no video
  const share = (on: number, off: number): number => {
    const retry = new StreamRetry('[panel/high]');
    // it was away before: the pause has grown to a minute
    for (let i = 0; i < 8; i++) retry.ended('HTTP 500', 0, 0);
    const up = (second: number): boolean => second % (on + off) < on;
    let recorded = 0;
    let given = 0;
    for (let second = 0; second < 3600; second++) if (up(second)) given++;
    for (let t = 0; t < 3600; ) {
      const from = t;
      while (t < 3600 && up(t)) t++;
      const video = t - from;
      recorded += video;
      if (video) retry.data(t * 1000);
      // a connection that fell silent is given up after 12 s
      if (video) t += 12;
      t += retry.ended(video ? 'no video for 12s' : 'HTTP 500', video * 1000, t * 1000).delayMs / 1000;
    }
    return recorded / given;
  };
  for (const [on, off] of [
    [20, 20],
    [30, 30],
    [40, 15],
    [50, 5],
  ]) {
    assert.ok(share(on, off) > 0.6, `${on} s of video and ${off} s of silence: ${Math.round(share(on, off) * 100)} % of it is recorded`);
  }

  // a stream that breaks at once is no video: the pause still grows, a server that is down is not asked every 2 s
  const broken = new StreamRetry('[panel/high]');
  let pause = 0;
  for (let i = 0; i < 6; i++) {
    pause = broken.ended('stream closed', 1200, i * 60_000).delayMs;
    broken.data(i * 60_000 + 30_000);
  }
  assert.equal(pause, 60_000);

  // each end is not a warning of its own: one in five minutes, with the number of the others
  const noisy = new StreamRetry('[panel/high]');
  const said: string[] = [];
  for (let second = 0; second <= 660; second += 30) {
    const end = noisy.ended('no video for 12s', 18_000, second * 1000);
    if (end.level === 'warn') said.push(end.message);
    noisy.data(second * 1000 + 5000);
  }
  assert.equal(said.length, 3, said.join('; '));
  assert.doesNotMatch(said[0], /more times/);
  assert.match(said[1], /it ended 9 more times in the last 5 min/);
}
{
  // the pause is up to a minute; an event of the camera or a recording asked for by hand does not wait for its end
  const rec = new Recorder({
    cameraId: 'waiting',
    role: 'high',
    rtspUrl: 'rtsp://127.0.0.1:1/cam',
    tsUrl: 'http://127.0.0.1:1/api/stream.ts?src=cam&video=all',
    audio: false,
    ffmpegPath: 'ffmpeg',
    dir: join(dir, 'waiting'),
    store: new Store(join(dir, 'waiting.db')),
    mode: 'event',
    preBufferSec: 0,
    postBufferSec: 0,
    segmentSec: 60,
    log: noop,
    onStateChange: noop,
    onSegment: noop,
  });
  const internals = rec as unknown as { restartTimer?: NodeJS.Timeout; pausedAt: number; spawn(): void };
  let tries = 0;
  internals.spawn = () => void tries++;
  const wait = (since: number): void => {
    internals.restartTimer = setTimeout(noop, 60_000);
    internals.pausedAt = Date.now() - since;
  };
  const later = (Date.now() + 30_000) * 1000;
  wait(10_000);
  rec.trigger(later);
  assert.equal(tries, 1, 'an event tries at once');
  assert.equal(internals.restartTimer, undefined);
  wait(500);
  rec.trigger(later);
  assert.equal(tries, 1, 'its updates do not try several times a second');
  clearTimeout(internals.restartTimer);
  wait(10_000);
  rec.trigger((Date.now() - 1000) * 1000);
  assert.equal(tries, 1, 'the end of an event records nothing');
  rec.setManual(later);
  assert.equal(tries, 2, 'a recording by hand tries at once');
  await rec.stop();
}

// ------------------------------------------------------------------ where a file ends
{
  // a file an older version wrote over a hole (the Xiaomi of the bench: 155 minutes): 6 s of video, then frames with
  // no keyframe 2.5 hours on by the camera's clock. The last frame the pass of the ends (index.ts) gives it is the one
  // before the hole: the frames after it cannot be decoded
  const parts = Array.from({ length: 6 }, (_, n) => stream('h264', { gops: 1, firstGop: n }));
  const offsets = parts.map((_, n) => parts.slice(0, n).reduce((sum, part) => sum + part.length, 0) + 2 * TS);
  const after = stream('h264', { gops: 1, firstGop: 6, keyframes: false, ptsOffset: 9000 * 90_000 });
  const path = join(dir, 'hole.ts');
  writeFileSync(path, Buffer.concat([...parts, after]));
  const T0 = 1_792_000_000_000_000;
  const row = {
    id: 1,
    camera_id: 'hole',
    role: 'high',
    start_us: T0,
    end_us: T0 + 9100 * US,
    path,
    bytes: statSync(path).size,
    codec: 'h264',
    codec_string: 'avc1.640015',
    width: 320,
    height: 240,
    video_pid: VIDEO_PID,
    audio_pid: -1,
    keyframes: JSON.stringify(offsets.map((offset, n) => [offset, T0 + n * US])),
  };
  assert.equal(((await lastFrameUs(row, 20 * US))! - T0) / US, 5.9, 'the last frame before the hole');
  assert.ok(((await lastFrameUs(row))! - T0) / US > 9000, 'and past it when no hole is asked for');
}
clock = realNow();
Date.now = () => clock;
{
  // the Xiaomi's stream stopped with its connection open (2026-10-14): a file of 6 s of video was closed 42 minutes
  // later and its row said all of it was recorded. The timeline showed the 42 minutes, and every picture asked there
  // read nothing. A file ends with its last frame, however long it stays open after it
  const t0 = clock;
  const { rec, store, feed } = recorder('end-stall');
  for (let n = 0; n < 6; n++) {
    clock = t0 + n * 1000;
    feed(stream('h264', { gops: 1, firstGop: n }));
  }
  clock = t0 + 42 * 60_000;
  await rec.stop();
  const [row] = store.segments('end-stall', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.equal((row.end_us - t0 * 1000) / US, 5.9, 'the file ends with its last frame, not when it was closed');
  store.close();
}
{
  // a file cut at its length ends where the next one starts, also when the video comes late (here 3 s from the 30th
  // second on: the file reached past the start of the next by the lateness)
  const t0 = clock;
  const { rec, store, feed } = recorder('end-cut');
  for (let n = 0; n < 63; n++) {
    clock = t0 + n * 1000 + (n >= 30 ? 3000 : 0);
    feed(stream('h264', { gops: 1, firstGop: n }));
    if (n === 45) {
      // the row of the file being written, flushed every few seconds: as far as its frames, not ahead by the lateness
      const live = (store.segment(rec.liveSegmentId!)!.end_us - t0 * 1000) / US;
      assert.ok(live > 40 && live <= 45.9, `the open file reaches its last frame flushed: ${live}`);
    }
  }
  await rec.stop();
  const [first, second] = store.segments('end-cut', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.ok(second, 'cut after a minute');
  assert.equal((first.end_us - t0 * 1000) / US, 60, 'the first file ends at the keyframe the second one starts with');
  assert.equal(first.end_us, second.start_us);
  store.close();
}
{
  // the video stops on the same connection and comes back hours later with the camera's clock run on (the Xiaomi
  // of the bench, 2026-10-15: one file of 155 minutes with 14 s of video at its start and a few frames at its end):
  // the file ends at its last frame before the hole, and the video after it is a file of its own from its keyframe
  const t0 = clock;
  const { rec, store, feed } = recorder('end-hole');
  for (let n = 0; n < 6; n++) {
    clock = t0 + n * 1000;
    feed(stream('h264', { gops: 1, firstGop: n }));
  }
  for (let n = 0; n < 3; n++) {
    clock = t0 + 9000_000 + n * 1000;
    feed(stream('h264', { gops: 1, firstGop: n, ptsOffset: 9000 * 90_000 }));
  }
  await rec.stop();
  const files = store.segments('end-hole', 'high', 0, Number.MAX_SAFE_INTEGER).map((s) => [(s.start_us - t0 * 1000) / US, (s.end_us - t0 * 1000) / US]);
  assert.deepEqual(files, [
    [0, 5.9],
    [9000, 9002.9],
  ]);
  store.close();
}
{
  // the video stops and the connection stays open with no frame in it (here the tables of the stream go on): the file
  // ends at its last frame 20 s on, and the camera is no longer said to record
  const t0 = clock;
  const { rec, store, feed, states } = recorder('end-quiet');
  for (let n = 0; n < 6; n++) {
    clock = t0 + n * 1000;
    feed(stream('h264', { gops: 1, firstGop: n }));
  }
  clock = t0 + 15_000;
  feed(Buffer.concat([pat(), pmt(CODECS.h264.streamType)]));
  assert.equal(rec.liveSegmentId !== undefined, true, 'a pause of 10 s is no end');
  clock = t0 + 26_000;
  feed(Buffer.concat([pat(), pmt(CODECS.h264.streamType)]));
  await settle();
  assert.equal(rec.liveSegmentId, undefined, 'no frame for 20 s: the file is closed');
  assert.equal(states.at(-1), false, 'and the camera does not record');
  const [row] = store.segments('end-quiet', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.equal((row.end_us - t0 * 1000) / US, 5.9);
  await rec.stop();
  store.close();
}
{
  // the process was busy for 30 s (a statistics query): the video waited in the socket and comes at once, with the
  // times the camera gave it. No hole, one file
  const t0 = clock;
  const { rec, store, feed } = recorder('end-busy');
  for (let n = 0; n < 5; n++) {
    clock = t0 + n * 1000;
    feed(stream('h264', { gops: 1, firstGop: n }));
  }
  clock = t0 + 35_000;
  feed(Buffer.concat(Array.from({ length: 31 }, (_, k) => stream('h264', { gops: 1, firstGop: 5 + k }))));
  await rec.stop();
  const files = store.segments('end-busy', 'high', 0, Number.MAX_SAFE_INTEGER).map((s) => [(s.start_us - t0 * 1000) / US, (s.end_us - t0 * 1000) / US]);
  assert.deepEqual(files, [[0, 35.9]]);
  store.close();
}
{
  // a camera's stream comes in chunks smaller than a keyframe (a picture of 2304x1296 is hundreds of KiB): the codec
  // is known only once the keyframe is whole, after the recorder has seen it start. The file began at the next
  // keyframe, and the first GOP of every connection was lost (50 s on the Xiaomi's second stream)
  const t0 = clock;
  const { rec, store, feed } = recorder('first-gop');
  for (let n = 0; n < 4; n++) {
    clock = t0 + n * 1000;
    const gop = stream('h264', { gops: 1, firstGop: n });
    for (let at = 0; at < gop.length; at += TS) feed(gop.subarray(at, at + TS));
  }
  await rec.stop();
  const [row] = store.segments('first-gop', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.equal((row.start_us - t0 * 1000) / US, 0, 'the file begins with the first keyframe of the connection');
  assert.deepEqual(parseKeyframes(row.keyframes).map((k) => (k.tsUs - t0 * 1000) / US), [0, 1, 2, 3]);
  const first = parseKeyframes(row.keyframes)[0];
  const head = readFileSync(row.path).subarray(first.offset, first.offset + TS);
  assert.equal(head[0], 0x47);
  assert.equal(head[1] & 0x40, 0x40, 'the index points at the first packet of the keyframe');
  assert.equal(((head[1] & 0x1f) << 8) | head[2], VIDEO_PID);
  store.close();
  // recording by events: nothing is recorded without an event, the GOP waits in the pre-buffer
  const quiet = recorder('first-gop-event', { mode: 'event' });
  for (let n = 0; n < 4; n++) {
    clock = t0 + n * 1000;
    const gop = stream('h264', { gops: 1, firstGop: n });
    for (let at = 0; at < gop.length; at += TS) quiet.feed(gop.subarray(at, at + TS));
  }
  await quiet.rec.stop();
  assert.deepEqual(quiet.store.segments('first-gop-event', 'high', 0, Number.MAX_SAFE_INTEGER), []);
  quiet.store.close();
}

// Short requests inside a long group of pictures must reach disk even if the next
// keyframe arrives only after the recording window has closed.
for (const codec of ['h264', 'h265'] as const) {
  for (const manual of [false, true]) {
    const name = 'short-' + codec + (manual ? '-manual' : '-event');
    const t0 = clock;
    const { rec, store, feed } = recorder(name, { mode: 'event' });
    for (let n = 0; n < 12; n++) {
      clock = t0 + n * 1000;
      if (n === 5 || n === 6) {
        const until = (t0 + 8000) * 1000;
        if (manual) rec.setManual(until);
        else rec.trigger(until);
        assert.equal(rec.isRecording, true, 'begin with the buffered keyframe without waiting');
      }
      feed(stream(codec, { gops: 1, firstGop: n, keyframes: n === 0 || n === 10 }));
    }
    await rec.stop();
    const rows = store.segments(name, 'high', 0, Number.MAX_SAFE_INTEGER);
    assert.equal(rows.length, 1, 'repeated triggers reuse one file');
    const [row] = rows;
    assert.equal(row.start_us, t0 * 1000);
    assert.equal(row.end_us, (t0 + 10000) * 1000);
    const keys = parseKeyframes(row.keyframes);
    assert.equal(keys.length, 1);
    assert.ok((await readKeyframe(row, keys[0]))?.data.length);
    assert.equal(row.bytes, statSync(row.path).size);
    const previous = stream(codec, { gops: 1 });
    const tail = stream(codec, { gops: 1, firstGop: 1, keyframes: false });
    assert.equal(row.bytes, previous.length + 9 * (tail.length - 2 * TS), '100 pictures stored once and both MPEG-TS tables');
    store.close();
  }
}
{
  const { rec, store, feed } = recorder('short-backlog', { mode: 'event' });
  rec.update({ preBufferSec: 3 });
  const start = clock;
  for (let n = 0; n < 7; n++) {
    clock = start + n * 1000;
    feed(stream('h264', { gops: 1, firstGop: n }));
  }
  clock = start + 6800;
  rec.trigger((clock + 2000) * 1000);
  await rec.stop();
  const [row] = store.segments('short-backlog', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(parseKeyframes(row.keyframes).map((k) => (k.tsUs - start * 1000) / US), [3, 4, 5, 6]);
  assert.equal(row.end_us, start * 1000 + 6900000, 'a stop before another packet preserves the latest buffered frame time');
  store.close();
}
{
  const { rec, store, feed } = recorder('delayed-event', { mode: 'event' });
  const start = clock;
  for (let n = 0; n < 7; n++) {
    clock = start + n * 1000;
    feed(stream('h264', { gops: 1, firstGop: n }));
  }
  clock = start + 6800;
  rec.trigger((clock + 2000) * 1000, undefined, start + 3900);
  await rec.stop();
  const [row] = store.segments('delayed-event', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.equal(row.start_us, (start + 3000) * 1000, 'use the buffered GOP containing the actual event start');
  store.close();
}
{
  const { rec, store, feed } = recorder('short-stalled', { mode: 'event' });
  feed(stream('h264', { gops: 1 }));
  clock += 35_000;
  rec.trigger((clock + 10000) * 1000);
  assert.equal(rec.isRecording, false, 'a stale picture cannot start a request after a stall');
  feed(stream('h264', { gops: 1, firstGop: 35, keyframes: false }));
  assert.equal(rec.isRecording, false, 'do not join motion to an old keyframe across a gap');
  clock += 1000;
  feed(stream('h264', { gops: 1, firstGop: 36 }));
  await rec.stop();
  const [fresh] = store.segments('short-stalled', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.equal(fresh.start_us, clock * 1000);
  store.close();
}

// ------------------------------------------------------------------ the demuxer once the codec is known
{
  // The recorder's demuxer learns the codec and the size of the picture from the first keyframe. It was given every
  // byte of every camera for as long as the recorder ran and put every frame together (a copy of each packet, another
  // of each frame) though nothing read it after that. It reads only the program tables now, and the packets the
  // recorder keeps are views of the chunk they came in.
  const pushed = new Map<TsDemuxer, number>();
  const realPush = TsDemuxer.prototype.push;
  TsDemuxer.prototype.push = function (this: TsDemuxer, chunk: Buffer, startOffset?: number) {
    pushed.set(this, (pushed.get(this) ?? 0) + chunk.length);
    return realPush.call(this, chunk, startOffset);
  };
  const t0 = clock;
  const { rec, store } = recorder('demux-after-codec');
  const feed = (chunk: Buffer) => (rec as unknown as { onData(c: Buffer): void }).onData(chunk);
  const internals = rec as unknown as { demux: TsDemuxer; codec?: { codec: string }; gop?: { packets: Buffer[] } };
  let total = 0;
  for (let n = 0; n < 10; n++) {
    clock = t0 + n * 1000;
    const gop = stream('h264', { gops: 1, firstGop: n });
    // in chunks of 4000 bytes: packets split between two of them
    for (let at = 0; at < gop.length; at += 4000) feed(gop.subarray(at, at + 4000));
    total += gop.length;
  }
  assert.equal(internals.codec?.codec, 'h264', 'the codec is known');
  const gopBytes = stream('h264', { gops: 1 }).length;
  const read = pushed.get(internals.demux) ?? 0;
  assert.ok(read < 2 * gopBytes, `the demuxer read the first GOP or so (${read} of ${total} bytes), not every one`);
  // a chunk the recorder keeps packets of: they are views of it, not copies
  clock = t0 + 10_000;
  const chunk = stream('h264', { gops: 1, firstGop: 10 });
  feed(chunk);
  assert.ok(internals.gop!.packets.length > 10);
  assert.ok(
    internals.gop!.packets.every((pkt) => pkt.buffer === chunk.buffer),
    'the packets of the GOP are views of the chunk',
  );
  await rec.stop();
  const [row] = store.segments('demux-after-codec', 'high', 0, Number.MAX_SAFE_INTEGER);
  assert.equal(parseKeyframes(row.keyframes).length, 11, 'every keyframe is still indexed');
  assert.equal(row.bytes, statSync(row.path).size, 'and every byte written');
  assert.deepEqual([row.codec, row.width, row.height], ['h264', 320, 240]);
  store.close();

  // a sound that a later table names is still learned (the first one named none)
  const AUDIO_PID = 0x101;
  const video = [0x1b, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0x00];
  const audio = [0x0f, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0xf0, 0x00];
  const pmtWithSound = psi(PMT_PID, [0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0x00, ...video, ...audio]);
  const sound = recorder('demux-later-sound');
  const soundDemux = () => (sound.rec as unknown as { demux: TsDemuxer }).demux;
  sound.feed(stream('h264', { gops: 2 }));
  assert.equal(soundDemux().audioPid, -1, 'no sound named yet');
  sound.feed(Buffer.concat([pat(), pmtWithSound, stream('h264', { gops: 1, firstGop: 2 })]));
  assert.equal(soundDemux().audioPid, AUDIO_PID, 'the sound of the later table is known');
  await sound.rec.stop();
  sound.store.close();

  // another codec on the next connection is learned, as before: a camera set from H.264 to H.265
  const changed = recorder('demux-codec-change');
  changed.feed(stream('h264', { gops: 3 }));
  (changed.rec as unknown as { onStreamEnd(reason: string, startedAt: number): void }).onStreamEnd('spec', clock);
  clock += 5000;
  changed.feed(stream('h265', { gops: 3, firstGop: 10 }));
  await changed.rec.stop();
  assert.deepEqual(
    changed.store.segments('demux-codec-change', 'high', 0, Number.MAX_SAFE_INTEGER).map((s) => s.codec),
    ['h264', 'h265'],
    'the file of the new connection is H.265',
  );
  changed.store.close();
  TsDemuxer.prototype.push = realPush;
}

// ------------------------------------------------------------------ a file closed without a keyframe
{
  // Its row is deleted (nothing in it can be played) and the file stayed on the disk for good, known to nobody: not
  // to the retention, not to the quota. It goes with its row now, closed by the recorder or by a failed write. No file
  // gets that far today (every one starts with a keyframe), so the spec takes its keyframes away.
  const keyless = (rec: Recorder) => {
    const segment = (rec as unknown as { segment?: { keyframes: unknown[]; path: string; stream: { destroy(error: Error): void } } }).segment!;
    segment.keyframes = [];
    return segment;
  };
  const closed = recorder('keyless-closed');
  closed.feed(stream('h264', { gops: 2 }));
  const first = keyless(closed.rec);
  await settle();
  assert.equal(existsSync(first.path), true, 'the file is on the disk');
  await closed.rec.stop();
  assert.deepEqual(closed.store.segments('keyless-closed', 'high', 0, Number.MAX_SAFE_INTEGER), [], 'the row is deleted');
  assert.equal(existsSync(first.path), false, 'and its file with it');
  closed.store.close();

  const failed = recorder('keyless-failed');
  failed.feed(stream('h264', { gops: 2 }));
  const second = keyless(failed.rec);
  await settle();
  assert.equal(existsSync(second.path), true);
  second.stream.destroy(Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' }));
  await settle();
  assert.deepEqual(failed.store.segments('keyless-failed', 'high', 0, Number.MAX_SAFE_INTEGER), [], 'a failed write: the row is deleted');
  assert.equal(existsSync(second.path), false, 'and its file with it, once the failed stream is closed');
  assert.ok(failed.logs.some((l) => l.level === 'error' && l.message.includes('write failed')), 'the failure is told');
  await failed.rec.stop();
  failed.store.close();
}

// ------------------------------------------------------------------ the sound stops while the video goes on
{
  // ffmpeg reads the sound as a second input; go2rtc dropped that reader when the camera reconnected and the video went
  // on: the door panel of the bench recorded an empty sound for 26 hours. The stream is started again once, the way an
  // end of the stream is; a camera without sound, sound that keeps coming and sound switched off start nothing.
  const AUDIO_PID = 0x101;
  const pmtWithSound = () =>
    psi(PMT_PID, [
      0x02, 0xb0, 0x17, 0x00, 0x01, 0xc1, 0x00, 0x00, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0x00,
      0x1b, 0xe0 | (VIDEO_PID >> 8), VIDEO_PID & 0xff, 0xf0, 0x00,
      0x0f, 0xe0 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0xf0, 0x00,
    ]);
  /** One frame of the camera's sound: a TS packet that starts a PES on the sound's PID (the recorder does not decode it). */
  const soundFrame = (pts: number, counter: { value: number }) => {
    counter.value = (counter.value + 1) & 0x0f;
    const pkt = Buffer.alloc(TS, 0x55);
    const stamp = [0x21 | ((Math.floor(pts / 2 ** 30) & 7) << 1), (pts >>> 22) & 0xff, ((pts >>> 14) & 0xfe) | 1, (pts >>> 7) & 0xff, ((pts << 1) & 0xfe) | 1];
    Buffer.from([0x47, 0x40 | (AUDIO_PID >> 8), AUDIO_PID & 0xff, 0x10 | counter.value, 0, 0, 1, 0xc0, 0, 0, 0x80, 0x80, 5, ...stamp]).copy(pkt);
    return pkt;
  };
  /** Second `n` of a camera: a GOP of ten H.264 frames and, `withSound`, eight frames of its sound. */
  const second = (n: number, withSound: boolean, counters: { video: { value: number }; sound: { value: number } }) => {
    const c = CODECS.h264;
    const out: Buffer[] = [pat(), pmtWithSound()];
    for (let frame = 0; frame < 10; frame++) {
      const pts = 90_000 + (n * 10 + frame) * 9000;
      out.push(...pes(pts, frame === 0 ? Buffer.concat([...c.header, c.key(n + 1)]) : c.delta(), counters.video));
      if (withSound && frame % 5 < 4) out.push(soundFrame(pts, counters.sound));
    }
    return Buffer.concat(out);
  };
  /**
   * A recorder with sound on (or off) fed `plan` seconds, one a clock second: true = video and sound, false = video
   * alone, null = nothing comes (the whole stream stalls). Returns the clock of each restart of the stream (a kill of
   * ffmpeg), counted before stop() kills it too.
   */
  async function run(name: string, sound: boolean, plan: (boolean | null)[]) {
    const r = recorder(name);
    r.rec.update({ audio: sound });
    const kills: number[] = [];
    (r.rec as unknown as { proc: { kill(signal: string): void } }).proc = { kill: () => kills.push(clock) };
    const counters = { video: { value: 0 }, sound: { value: 0 } };
    const t0 = clock;
    let lastSound: number | undefined;
    plan.forEach((withSound, n) => {
      clock = t0 + n * 1000;
      if (withSound === null) return;
      if (withSound) lastSound = clock;
      r.feed(second(n, withSound, counters));
    });
    const restarts = [...kills];
    await r.rec.stop();
    r.store.close();
    return { restarts, lastSound, logs: r.logs };
  }
  const seconds = (withSound: number, without: number) => [...Array<boolean>(withSound).fill(true), ...Array<boolean>(without).fill(false)];

  for (const recover of [false, true]) {
    const name = recover ? 'sound-returns' : 'sound-waits';
    const { rec, feed, store } = recorder(name, { mode: 'event' });
    rec.update({ audio: true });
    const kills: number[] = [];
    (rec as unknown as { proc: { kill(signal: string): void } }).proc = { kill: () => kills.push(clock) };
    const counters = { video: { value: 0 }, sound: { value: 0 } };
    const start = clock;
    for (let n = 0; n < 42; n++) {
      clock = start + n * 1000;
      if (n === 2) rec.trigger((start + 35_000) * 1000);
      feed(second(n, n < 5 || (recover && n >= 30), counters));
      if (n < 35) assert.equal(kills.length, 0, 'recovering the microphone must not kill video during the event');
    }
    assert.equal(kills.length, recover ? 0 : 1, 'only a persistent sound outage is retried once the event has ended');
    await rec.stop();
    store.close();
  }
  const lost = await run('sound-lost', true, seconds(5, 40));
  assert.equal(lost.restarts.length, 1, `sound gone for 40 s with the video going on: the stream starts again once (${lost.restarts.length})`);
  const after = lost.restarts[0]! - lost.lastSound!;
  assert.ok(after > SOUND_GAP_MS && after <= SOUND_GAP_MS + 1000, `it starts again when the gap passes ${SOUND_GAP_MS / 1000} s: ${after / 1000} s`);
  assert.ok(lost.logs.some((l) => l.level === 'warn' && l.message.includes('sound')), 'and says so');

  assert.deepEqual((await run('sound-kept', true, seconds(45, 0))).restarts, [], 'sound that keeps coming: nothing');
  assert.deepEqual((await run('sound-never', true, seconds(0, 45))).restarts, [], 'a camera that sent no sound in this connection: nothing (no loop on a dead microphone)');
  assert.deepEqual((await run('sound-off', false, seconds(5, 40))).restarts, [], 'sound switched off: its packets are not watched');
  // the whole stream stalls for 30 s and comes back with the video a moment ahead of the sound: no restart for that
  const stalled = [...seconds(5, 0), ...Array<null>(30).fill(null), ...seconds(0, 3), ...seconds(20, 0)];
  assert.deepEqual((await run('sound-stall', true, stalled)).restarts, [], 'a stall of the whole stream is no lost sound');
  // and after such a stall the sound that does not come back is still found, a full gap after the video returned
  const stalledThenLost = [...seconds(5, 0), ...Array<null>(30).fill(null), ...seconds(0, 30)];
  assert.equal((await run('sound-stall-lost', true, stalledThenLost)).restarts.length, 1, 'sound that stays away after a stall: one restart');
}
Date.now = realNow;

console.log(
  'recorder.spec: keyframes behind parameter sets and a long SEI (H.264, HEVC), no-keyframe warning, failing index database, broken file, stop() waits for a closing file, frame times (healthy stream as before, stalls, drift), short event and manual recording within a GOP, audio reconnect deferred during events, sound on: the MPEG-TS video with the sound of the camera, the MPEG-TS alone without sound, a new address while go2rtc is asked, no restart by an update that does not name the sound, a file ends with its last frame, the demuxer only until the codec is known, a file without a keyframe goes with its row — ok',
);
process.exit(0);
