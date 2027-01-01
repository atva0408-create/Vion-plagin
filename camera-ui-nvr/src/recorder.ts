import { spawn } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createWriteStream, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { probeCodec } from './media/codec.js';
import { keyframeStart, ptsDelta, TS_PACKET, TsDemuxer } from './media/ts-demux.js';

import type { ChildProcess } from 'node:child_process';
import type { WriteStream } from 'node:fs';
import type { CodecInfo } from './media/codec.js';
import type { Store } from './store.js';

export interface RecorderOptions {
  cameraId: string;
  role: string;
  /** go2rtc MPEG-TS endpoint (`/api/stream.ts?src=…`): preferred, no transcoding process needed. */
  tsUrl?: string;
  /** Fallback: RTSP restream copied to MPEG-TS by ffmpeg. */
  rtspUrl: string;
  /**
   * Record sound. go2rtc's own MPEG-TS carries only AAC, and cameras mostly send G.711 or Opus, so the sound goes
   * through ffmpeg, which turns it into AAC (see `audioUrl`).
   */
  audio?: boolean;
  /**
   * The camera's sound alone over RTSP. With `tsUrl` and sound on, ffmpeg copies the video from go2rtc's MPEG-TS and
   * adds this sound beside it; a camera that sends no sound is recorded from the MPEG-TS alone.
   */
  audioUrl?: string;
  ffmpegPath: string;
  dir: string;
  store: Store;
  mode: 'continuous' | 'event';
  preBufferSec: number;
  postBufferSec: number;
  segmentSec: number;
  log: (level: 'log' | 'warn' | 'error' | 'debug', message: string) => void;
  onStateChange: (recording: boolean) => void;
  onSegment: () => void;
  /** a write to the database that failed: a damaged one is replaced (recovery.ts) */
  onStoreError?: (error: unknown) => void;
}

interface Gop {
  tsUs: number;
  lastUs: number;
  packets: Buffer[];
  bytes: number;
}

interface OpenSegment {
  id: number;
  path: string;
  stream: WriteStream;
  startUs: number;
  /**
   * The time of its last frame (of the keyframe the next file starts with, once cut). Not the clock: a stream that
   * stopped with its connection open (a Xiaomi, 2026-10-14) kept a file of 6 s open for 42 minutes, and its row said
   * all of them were recorded.
   */
  endUs: number;
  bytes: number;
  keyframes: [number, number][];
  lastFlush: number;
  /** The last write of the index row failed (said once, not at every flush). */
  indexFailed?: boolean;
}

/** A video frame whose picture NAL has not arrived yet: its packets in arrival order, the sound between them included. */
interface HeldFrame {
  packets: Buffer[];
  /** The last bytes seen of the frame: a start code may be split between two packets. */
  tail: Buffer;
  tsUs: number | undefined;
}

const FLUSH_MS = 4000;
/** Video that runs this long without a keyframe is reported: nothing can start or be cut until one comes. */
const NO_KEYFRAME_WARN_MS = 30_000;
/**
 * Video that stops this long ends its file at its last frame; what comes after is a file of its own from its keyframe.
 * A stream that stopped with its connection open kept its file open (the Xiaomi of the bench: 155 minutes with 14 s
 * of video at the start and a few frames at the end), and the timeline showed the hole recorded.
 */
export const FRAME_GAP_US = 20_000_000;
/**
 * Sound that stopped this long while the video goes on starts the stream again. The sound is a second input of ffmpeg
 * (the camera's RTSP, `separateAudio`) and go2rtc drops that reader when the camera reconnects, while the MPEG-TS of
 * the video keeps its reader and goes on: ffmpeg wrote the video with an empty sound for good (the door panel of the
 * bench, 26 hours from 2026-12-02 15:38, «0 channels» in every file). A camera sends sound all the time (silence is
 * frames too), so a gap this long is a lost input, not a quiet room.
 */
export const SOUND_GAP_MS = 20_000;
/** Video that stopped this long is a stall of the whole stream, not a lost sound (watchSound). */
const VIDEO_STALL_MS = 5000;
/** A recorder without a picture for this long would not record an event (Recorder.ready): longer than a camera takes to come back. */
const VIDEO_LOST_MS = 20_000;
/** A frame waits for its picture NAL no longer than this many TS packets (~750 KiB, far more than any parameter sets and SEI). */
const HELD_MAX_PACKETS = 4096;
const EMPTY = Buffer.alloc(0);
/** Large backwards jumps reset PTS. Forward jumps can also be dropped pictures. */
const PTS_JUMP_TICKS = 5 * 90_000;
/** Extra history for delayed event notifications, independent of the configured pre-buffer. */
const EVENT_HEADROOM_US = 4_000_000;
/** How far the recorded time may be from the wall clock before it is brought back. */
const DRIFT_MAX_US = 5_000_000;
/** A lag is drift, and corrected, only once every frame has had it for this long. */
const DRIFT_PERSIST_US = 60_000_000;
/** The anchor follows the stream in whole hours: 33 bits of PTS tell a difference only up to 13 hours. */
const PTS_HOUR = 3600 * 90_000;
const PTS_WRAP = 2 ** 33;

/**
 * Records one camera stream tier. ffmpeg copies the go2rtc RTSP restream into MPEG-TS (no transcode);
 * the recorder splits it into segment files at keyframes and indexes every keyframe for seeking.
 */
/** The pause before the first try again after a stream ended, and the longest one. */
const FIRST_RETRY_MS = 2000;
const MAX_RETRY_MS = 60_000;
/** A connection that gave this much video worked: when it ends, the next try comes at once again. */
const STEADY_VIDEO_MS = 5000;
/** A camera that comes and goes ends its stream several times a minute: told once in this time, with their number. */
const DROPS_TOLD_MS = 5 * 60_000;

/**
 * When a recorder tries its stream again and what it says about it. A camera that does not answer (VION Sensor 89C0, all
 * night) wrote a warning a minute, each one an event of the system panel too: its first end is told, then once that it
 * goes on quietly when the pause reached a minute, and that it answers again when data comes after that.
 *
 * The pause grows only while no video comes. It went back to its first seconds only after a connection of a minute: the
 * door panel, on a poor network, gave half a minute of video at a time between silences, and after each of them the
 * recorder waited a whole minute. From 22:45 on 2026-12-28 to 00:18, 72 events kept next to no video of it.
 */
export class StreamRetry {
  private backoffMs = FIRST_RETRY_MS;
  /** since when the stream ends without data coming in between */
  private failingSince: number | undefined;
  private quiet = false;
  /** when an end was told last, and how many came since */
  private told: { at: number; ends: number } | undefined;

  constructor(private readonly label: string) {}

  /** The stream ended after `videoMs` of video: when to try again, and what to say how loud. */
  public ended(reason: string, videoMs: number, now: number): { delayMs: number; level: 'warn' | 'debug'; message: string } {
    if (videoMs >= STEADY_VIDEO_MS) this.backoffMs = FIRST_RETRY_MS;
    const delayMs = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_RETRY_MS);
    const message = `${this.label} stream ended (${reason}); retrying in ${delayMs / 1000}s`;
    if (this.failingSince === undefined) {
      this.failingSince = now;
      if (this.told && now - this.told.at < DROPS_TOLD_MS) {
        this.told.ends++;
        return { delayMs, level: 'debug', message };
      }
      const ends = this.told?.ends ?? 0;
      const minutes = this.told ? Math.round((now - this.told.at) / 60_000) : 0;
      this.told = { at: now, ends: 0 };
      return { delayMs, level: 'warn', message: ends ? `${message}; it ended ${ends} more times in the last ${minutes} min` : message };
    }
    if (!this.quiet && delayMs >= MAX_RETRY_MS) {
      this.quiet = true;
      const since = new Date(this.failingSince).toISOString().slice(11, 16);
      return {
        delayMs,
        level: 'warn',
        message: `${this.label} does not answer since ${since} UTC (${reason}): tried again every ${MAX_RETRY_MS / 1000} s, quietly until it answers`,
      };
    }
    return { delayMs, level: 'debug', message };
  }

  /** Data came: what to say, once, when the stream was said not to answer. */
  public data(now: number): string | undefined {
    if (this.failingSince === undefined) return undefined;
    const { failingSince, quiet } = this;
    this.failingSince = undefined;
    this.quiet = false;
    return quiet ? `${this.label} answers again after ${Math.round((now - failingSince) / 60_000)} min` : undefined;
  }
}

export class Recorder {
  private proc: ChildProcess | undefined;
  private httpAbort: AbortController | undefined;
  private stopped = false;
  private restartTimer: NodeJS.Timeout | undefined;
  /** When the pause before the next try began. */
  private pausedAt = 0;
  private retry: StreamRetry;
  private watchdog: NodeJS.Timeout | undefined;
  private lastCheckMs = 0;
  private deferredStall: number | undefined;
  private recovery: AbortController | undefined;
  private nextSoundCheck = 0;
  private directUntil = 0;

  private demux: TsDemuxer;
  private codec: CodecInfo | undefined;
  private patPacket: Buffer | undefined;
  private pmtPacket: Buffer | undefined;
  private pmtPid = -1;
  private pending = Buffer.alloc(0);

  private anchor: { pts: number; us: number } | undefined;
  /** PTS of the video frame before this one. */
  private lastPts: number | undefined;
  /** The frames arriving late in a row: since when (wall clock), and the smallest lag among them. */
  private late: { sinceUs: number; minUs: number } | undefined;
  private held: HeldFrame | undefined;
  /** When the last keyframe came, or the first frame of a stream that has had none yet. */
  private keyframeMs: number | undefined;
  /** When the last video frame came, by the clock: a connection open with no frame in it ends the file (FRAME_GAP_US). */
  private videoMs: number | undefined;
  /** When the first video frame of this connection came. */
  private firstVideoMs: number | undefined;
  /** When the last packet of the camera's sound came in this connection; none yet: nothing is watched (SOUND_GAP_MS). */
  private soundMs: number | undefined;
  /** The stream was started again for its lost sound: once per connection, the next one watches anew. */
  private soundRestarted = false;
  private soundDeferred = false;
  private keyframeWarned = false;
  private gop: Gop | undefined;
  private ring: Gop[] = [];
  private segment: OpenSegment | undefined;
  private recordUntilUs = 0;
  /** Extra time ONLY while the worker is waiting to close an event. Its end releases just that event. */
  private readonly renewals = new Map<string, number>();
  /** Recording started by hand; kept apart from `recordUntilUs` so stopping it never cuts a detection's recording. */
  private manualUntilUs = 0;
  private triggeredAtUs = 0;
  private recording = false;
  /** Last GOP written to a closed segment: the pre-buffer of the next one must not repeat it. */
  private lastWrittenGopUs = -1;
  /** Closes nobody awaits (a file cut at its length, the end of a stream) that are still writing: `stop()` waits for them. */
  private readonly closing = new Set<Promise<void>>();

  constructor(private opts: RecorderOptions) {
    this.demux = this.createDemuxer();
    this.retry = new StreamRetry(this.label);
    mkdirSync(opts.dir, { recursive: true });
  }

  private createDemuxer(): TsDemuxer {
    return new TsDemuxer((au) => {
      if (au.keyframe && !this.codec && this.demux.codec) {
        this.codec = probeCodec(au.data, this.demux.codec);
        if (!this.codec) return;
        this.opts.log('log', `${this.label} ${this.codec.codecString} ${this.codec.width}x${this.codec.height}`);
        // the codec is known once its keyframe is whole, after the keyframe began a GOP (a picture of hundreds of KiB
        // comes in many chunks): a continuous recording begins with that GOP, it waited for the next keyframe (the
        // first GOP of every connection was lost, 50 s on the Xiaomi's second stream)
        if (this.opts.mode === 'continuous' && !this.segment && this.gop && !this.stopped) this.openSegment(this.gop.tsUs, [this.gop]);
        else if (this.triggeredAtUs) this.tryBufferedStart();
      }
    });
  }

  private get label(): string {
    return `[${this.opts.cameraId}/${this.opts.role}]`;
  }

  public get isRecording(): boolean {
    return this.recording;
  }

  public get mode(): string {
    return this.opts.mode;
  }

  /**
   * Whether an event would be recorded now: the video comes and there is a keyframe to begin with. A recorder that waits
   * for events is not recording either way, and one that got no video for hours looked the same as one with nothing to do.
   */
  public get ready(): boolean {
    return this.codec !== undefined && this.gop !== undefined && this.videoMs !== undefined && Date.now() - this.videoMs < VIDEO_LOST_MS;
  }

  public start(): void {
    this.stopped = false;
    this.spawn();
  }

  public update(opts: Partial<RecorderOptions>): void {
    const restart =
      (opts.rtspUrl !== undefined && opts.rtspUrl !== this.opts.rtspUrl) ||
      ('tsUrl' in opts && opts.tsUrl !== this.opts.tsUrl) ||
      // given as undefined when the sound is switched off; an update that does not name it (the ffmpeg the host found
      // at the start) is no change of it: every recorder with sound was restarted a moment after each start
      ('audioUrl' in opts && opts.audioUrl !== this.opts.audioUrl) ||
      (opts.audio !== undefined && opts.audio !== this.opts.audio);
    this.opts = { ...this.opts, ...opts };
    if (restart && (this.proc || this.httpAbort || this.restartTimer)) {
      // The old address may still be probing for audio or waiting a minute for a retry.
      this.disconnect();
      this.closeSegmentSoon();
      this.resetStream();
      this.directUntil = 0;
      this.retry = new StreamRetry(this.label);
      this.spawn();
    }
  }

  /** Event mode: keep recording until `untilUs` (extended by each detection update). */
  public trigger(untilUs: number, renewal?: { id: string; ended: boolean }, startedMs?: number): void {
    const nowUs = Date.now() * 1000;
    if (!this.segment && this.recordingUntilUs <= nowUs) this.triggeredAtUs = 0;
    if (!this.segment && !this.triggeredAtUs && untilUs > nowUs) {
      // A detection can arrive after the next keyframe. Use only the extra history already in the ring.
      const startUs = startedMs !== undefined && Number.isFinite(startedMs) && startedMs > 0 ? Math.round(startedMs * 1000) : nowUs;
      this.triggeredAtUs = Math.max(nowUs - EVENT_HEADROOM_US, Math.min(startUs, nowUs));
    }
    if (renewal && !renewal.ended) {
      for (const [id, until] of this.renewals) if (until <= nowUs) this.renewals.delete(id);
      this.renewals.set(renewal.id, Math.max(untilUs, this.renewals.get(renewal.id) ?? 0));
    } else {
      if (renewal) this.renewals.delete(renewal.id);
      this.recordUntilUs = Math.max(this.recordUntilUs, untilUs);
    }
    if (untilUs > nowUs) this.tryNow();
    if (!this.segment) this.tryBufferedStart();
  }

  /**
   * Something is to be recorded while the recorder waits before its next try, up to a minute long: the detection sees
   * the camera, so its video is back, or it is asked for by hand.
   */
  private tryNow(): void {
    if (!this.restartTimer || Date.now() - this.pausedAt < FIRST_RETRY_MS) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    this.spawn();
  }

  private get recordingUntilUs(): number {
    let until = Math.max(this.recordUntilUs, this.manualUntilUs);
    for (const expiry of this.renewals.values()) until = Math.max(until, expiry);
    return until;
  }

  /** Records until `untilUs` whatever the detections say; 0 ends the manual recording (detections keep theirs). */
  public setManual(untilUs: number): void {
    const nowUs = Date.now() * 1000;
    if (!this.segment && this.recordingUntilUs <= nowUs) this.triggeredAtUs = 0;
    if (untilUs > nowUs && !this.segment && !this.triggeredAtUs) this.triggeredAtUs = nowUs;
    this.manualUntilUs = untilUs;
    if (untilUs > nowUs) this.tryNow();
    if (untilUs > 0 && !this.segment) this.tryBufferedStart();
  }

  /** Detach first. The old process or HTTP request can still deliver data and close after the next start. */
  private disconnect(): void {
    this.stopMonitor();
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const proc = this.proc;
    const abort = this.httpAbort;
    this.proc = undefined;
    this.httpAbort = undefined;
    proc?.kill('SIGKILL');
    abort?.abort();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.disconnect();
    const closing = this.closeSegment();
    this.resetStream();
    await closing;
    // a file cut a moment ago may still be closing: its index is written after its last bytes, and at shutdown the
    // database is closed as soon as the recorders have stopped
    await Promise.all(this.closing);
  }

  private spawn(): void {
    if (this.stopped || this.proc || this.httpAbort || this.restartTimer) return;
    if (this.opts.tsUrl && (!this.opts.audio || Date.now() < this.directUntil)) {
      this.fetchTs(this.opts.tsUrl);
      return;
    }
    if (this.opts.tsUrl && this.opts.audioUrl) {
      void this.startWithAudio(this.opts.tsUrl);
      return;
    }
    this.runFfmpeg(ffmpegArgs(this.opts, false));
  }

  /**
   * Sound on: ffmpeg copies the video of go2rtc's MPEG-TS and adds the camera's sound as AAC. Copied from RTSP instead,
   * the HEVC of a Xiaomi camera came without timestamps and ffmpeg stopped at once ("first pts and dts value must be
   * set"): with sound on, those cameras recorded nothing. A camera that sends no sound, or a go2rtc that does not
   * say, keeps the MPEG-TS alone, the way without sound.
   */
  private async startWithAudio(tsUrl: string): Promise<void> {
    const probe = probeUrlOf(tsUrl);
    const abort = new AbortController();
    this.httpAbort = abort;
    const audio = probe
      ? sendsAudio(await getJson(probe, abort.signal).catch(() => {
          if (!abort.signal.aborted) this.opts.log('debug', `${this.label} audio probe unavailable, starting video and checking again`);
          return undefined;
        }))
      : false;
    if (this.httpAbort !== abort) return;
    this.httpAbort = undefined;
    if (audio && this.opts.audioUrl) this.runFfmpeg(ffmpegArgs(this.opts, true));
    else this.fetchTs(withSound(tsUrl));
  }

  private monitorStream(started: number): void {
    this.nextSoundCheck = 0;
    this.lastCheckMs = started;
    this.deferredStall = undefined;
    const timer = setInterval(() => {
      if (this.watchdog === timer) this.checkStream(started);
    }, 2000);
    this.watchdog = timer;
    timer.unref();
  }

  private stopMonitor(): void {
    clearInterval(this.watchdog);
    this.watchdog = undefined;
    this.recovery?.abort();
    this.recovery = undefined;
  }

  /** A live socket or an ffmpeg process can stay open with no pictures, even with sound still coming. */
  private checkStream(started: number): void {
    if (this.stopped || (!this.proc && !this.httpAbort)) return;
    const now = Date.now();
    const late = now - this.lastCheckMs > 4000;
    this.lastCheckMs = now;
    const last = this.videoMs ?? started;
    const idle = now - last;
    if (idle >= (this.videoMs === undefined ? 30_000 : 12_000)) {
      // After an event loop pause, overdue timers can run before buffered pictures reach the reader.
      // Give I/O one turn. A second late tick with the same last frame must still recover a dead input.
      if (late && this.deferredStall !== last) {
        this.deferredStall = last;
        this.opts.log('debug', `${this.label} delayed stream check, waiting for queued pictures`);
        return;
      }
      if (this.proc) this.directUntil = now + 60_000;
      this.disconnect();
      this.onStreamEnd(`no video for ${Math.floor(idle / 1000)}s`);
      return;
    }
    if (!this.opts.audio || !this.opts.audioUrl || !this.opts.tsUrl || idle > VIDEO_STALL_MS) return;
    if (this.videoMs === undefined || this.recovery || now < this.nextSoundCheck || now < this.directUntil) return;
    if (now - (this.soundMs ?? started) < SOUND_GAP_MS) return;
    const probe = probeUrlOf(this.opts.tsUrl);
    if (!probe) return;
    const controller = new AbortController();
    this.recovery = controller;
    this.nextSoundCheck = now + 60_000;
    void this.recoverSound(probe, controller);
  }

  /** Recheck a negative startup probe without taking the active stream or a long event down. */
  private async recoverSound(probe: string, controller: AbortController): Promise<void> {
    const { signal } = controller;
    try {
      const result = await getJson(probe, signal);
      if (signal.aborted || this.recovery !== controller) return;
      if (!sendsAudio(result)) {
        this.nextSoundCheck = Date.now() + 120_000;
        return;
      }
      this.opts.log('debug', `${this.label} audio available, checking a replacement stream`);
      const replacement = await prepareSound(this.opts, signal);
      if (signal.aborted || this.recovery !== controller) {
        replacement.proc.kill('SIGKILL');
        return;
      }
      this.recovery = undefined;
      // Only a decoder-ready replacement can end the old reader. Never bridge a real video stall.
      const boundary = Date.now() * 1000;
      const adjacent = this.segment && Math.abs(boundary - this.segment.endUs) <= 250_000;
      this.disconnect();
      this.closeSegmentSoon(adjacent ? boundary : undefined);
      this.resetStream();
      this.attachFfmpeg(replacement.proc);
      this.onData(replacement.head);
      this.opts.log('log', `${this.label} audio restored with AAC and video`);
    } catch (error) {
      if (signal.aborted) return;
      const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'stream unavailable';
      this.opts.log('warn', `${this.label} audio recovery failed (${reason}), keeping video`);
      this.nextSoundCheck = Date.now() + 120_000;
    } finally {
      if (this.recovery === controller) this.recovery = undefined;
    }
  }

  private runFfmpeg(args: string[]): void {
    const proc = spawn(this.opts.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    this.attachFfmpeg(proc);
  }

  private attachFfmpeg(proc: ChildProcess): void {
    this.proc = proc;
    const startedAt = Date.now();
    this.monitorStream(startedAt);

    let stderr = '';
    proc.stderr!.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-2000);
    });
    proc.stdout!.on('data', (chunk: Buffer) => {
      if (this.proc === proc) this.onData(chunk);
    });
    proc.stdout!.resume();
    proc.on('error', (err) => {
      if (this.proc === proc) this.opts.log('error', `${this.label} ffmpeg: ${err.message}`);
    });
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.proc = undefined;
      if (this.videoMs === undefined && this.opts.tsUrl && this.opts.audioUrl) this.directUntil = Date.now() + 60_000;
      const known = /timed out|connection refused|invalid data|broken pipe|connection reset|end of file/i.exec(stderr);
      const detail = stderr.trim() ? ': ' + (known?.[0] ?? 'input error') : '';
      this.onStreamEnd(`ffmpeg ${code ?? 'signal'}${detail}`);
    });
  }

  /** Reads go2rtc's own MPEG-TS stream over HTTP(S) (self-signed local certificate). */
  private fetchTs(url: string): void {
    const abort = new AbortController();
    this.httpAbort = abort;
    const startedAt = Date.now();
    this.monitorStream(startedAt);
    const u = new URL(url);
    const request = u.protocol === 'https:' ? httpsRequest : httpRequest;
    const finish = (reason: string) => {
      if (this.httpAbort !== abort) return;
      this.httpAbort = undefined;
      this.onStreamEnd(reason);
    };
    const req = request(u, { method: 'GET', rejectUnauthorized: false, signal: abort.signal, timeout: 20_000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(`HTTP ${res.statusCode}`);
        return;
      }
      res.on('data', (chunk: Buffer) => {
        if (this.httpAbort === abort) this.onData(chunk);
      });
      res.on('end', () => finish('stream closed'));
      res.on('error', (err) => finish(err.message));
    });
    req.on('timeout', () => req.destroy(new Error('no data for 20s')));
    req.on('error', (err) => finish(err.message));
    req.end();
  }

  private onStreamEnd(reason: string): void {
    this.stopMonitor();
    const videoMs = this.videoMs !== undefined && this.firstVideoMs !== undefined ? this.videoMs - this.firstVideoMs : 0;
    this.closeSegmentSoon();
    this.resetStream();
    if (this.stopped) return;
    const now = Date.now();
    const next = this.retry.ended(reason, videoMs, now);
    this.opts.log(next.level, next.message);
    this.pausedAt = now;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      this.spawn();
    }, next.delayMs);
  }

  private resetStream(): void {
    this.pending = Buffer.alloc(0);
    this.anchor = undefined;
    this.lastPts = undefined;
    this.late = undefined;
    this.held = undefined;
    this.keyframeMs = undefined;
    this.videoMs = undefined;
    this.firstVideoMs = undefined;
    this.soundMs = undefined;
    this.soundRestarted = false;
    this.soundDeferred = false;
    this.gop = undefined;
    this.ring = [];
    // the next connection may carry another codec, resolution or PID (camera reconfigured, fallback
    // source): learn the stream again instead of filtering it with the old one
    this.demux = this.createDemuxer();
    this.codec = undefined;
    this.patPacket = undefined;
    this.pmtPacket = undefined;
    this.pmtPid = -1;
  }

  private onData(chunk: Buffer): void {
    const back = this.retry.data(Date.now());
    if (back) this.opts.log('log', back);
    // The demuxer is there to learn the codec and the size of the picture from the first keyframe of a connection;
    // after that it reads only the program tables (onPacket). It was given every byte of every camera for as long as
    // the recorder ran and put each frame together (a copy of each packet, another of each frame), and nothing read
    // what it made: the GOPs, the files and their index come from the packets below. Another codec or size is learned
    // the same way as before, by the next connection (resetStream).
    if (!this.codec) this.demux.push(chunk);
    const data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    let i = 0;
    while (i < data.length && data[i] !== 0x47) i++;
    for (; i + TS_PACKET <= data.length; i += TS_PACKET) {
      if (data[i] !== 0x47) {
        while (i < data.length && data[i] !== 0x47) i++;
        i -= TS_PACKET;
        continue;
      }
      // A view, not a copy: a chunk is a buffer of its own that nothing writes to again, and its packets are kept
      // together (a GOP, the pre-buffer), so a view holds no more memory than its copy did. The copy was an
      // allocation for each 188 bytes of every camera.
      this.onPacket(data.subarray(i, i + TS_PACKET));
    }
    this.pending = Buffer.from(data.subarray(i));
    // after the chunk is read: video that waited in the socket while this process was busy comes in it, and is no hole
    if (this.segment && this.videoMs !== undefined && (Date.now() - this.videoMs) * 1000 > FRAME_GAP_US) this.closeSegmentSoon();
    this.watchSound();
  }

  /**
   * The sound of this connection stopped while its video goes on: the stream is started again, once, the way an end of
   * it is (ffmpeg does not end by itself, its sound is a second input that may end alone; see SOUND_GAP_MS). Only sound
   * that came and stopped: a camera that sent none in this connection is left alone, or a dead microphone would cut
   * the video every 20 s.
   */
  private watchSound(): void {
    if (this.soundMs === undefined || this.soundRestarted || this.videoMs === undefined) return;
    const now = Date.now();
    // the video has stopped too: the whole stream stalls, and the end of the file and of the stream deal with that
    if (now - this.videoMs > VIDEO_STALL_MS || now - this.soundMs <= SOUND_GAP_MS) return;
    // Reconnecting the audio input also tears down the video. Preserve a
    // requested recording (including the wait for its first keyframe) and
    // retry when it ends only if sound has still not returned.
    if (now * 1000 < this.recordingUntilUs || (this.opts.mode === 'event' && this.segment)) {
      if (!this.soundDeferred) this.opts.log('warn', `${this.label} sound interrupted during recording, keeping video connected`);
      this.soundDeferred = true;
      return;
    }
    this.soundRestarted = true;
    // With separate inputs warm a verified replacement, even for long continuous recordings.
    if (this.opts.tsUrl && this.opts.audioUrl) return;
    const gapS = Math.round((now - this.soundMs) / 1000);
    this.opts.log('warn', `${this.label} the sound stopped ${gapS} s ago while the video goes on: starting the stream again to get it back`);
    this.proc?.kill('SIGKILL');
    this.httpAbort?.abort();
  }

  private onPacket(pkt: Buffer): void {
    const pusi = (pkt[1] & 0x40) !== 0;
    const pid = ((pkt[1] & 0x1f) << 8) | pkt[2];

    if (pid === 0) {
      // the tables are kept for as long as the connection runs: copies, not the whole chunks they came in
      this.patPacket = Buffer.from(pkt);
      const s = 4 + 1 + pkt[4];
      this.pmtPid = ((pkt[s + 10] & 0x1f) << 8) | pkt[s + 11];
      // the demuxer has the whole chunks only until the codec is known (onData): a sound a later table names is read still
      if (this.codec) this.demux.tables(pkt);
      return;
    }
    if (pid === this.pmtPid) {
      this.pmtPacket = Buffer.from(pkt);
      if (this.codec) this.demux.tables(pkt);
      return;
    }
    const audio = this.opts.audio === true && pid === this.demux.audioPid;
    if ((pid !== this.demux.videoPid && !audio) || !this.demux.codec) return;
    if (audio) {
      if (this.recovery) {
        this.recovery.abort();
        this.recovery = undefined;
      }
      this.soundMs = Date.now();
      this.soundDeferred = false;
    }

    if (pusi && !audio) {
      // the frame before this one ended without a picture (parameter sets or SEI alone): it starts nothing
      this.release(false);
      this.watchKeyframes();
      const now = Date.now();
      // the video comes back after a stall of the whole stream, a moment ahead of its sound: the sound gets a full gap
      // to come back too, or the first chunk after the stall would start the stream again for nothing
      if (this.soundMs !== undefined && this.videoMs !== undefined && now - this.videoMs > VIDEO_STALL_MS) this.soundMs = now;
      this.videoMs = now;
      this.firstVideoMs ??= now;
      const pes = payloadOf(pkt);
      const pts = pes && pes[7] & 0x80 ? readPts(pes, 9) : undefined;
      const frameUs = pts === undefined ? undefined : this.frameTime(pts);
      if (pes) {
        this.held = { packets: [], tail: EMPTY, tsUs: frameUs };
        this.hold(pkt, pes.subarray(9 + pes[8]));
        return;
      }
    }
    if (this.held) this.hold(pkt, audio ? undefined : tsPayload(pkt));
    else this.keep(pkt);
  }

  /**
   * The wall-clock time of a video frame: the anchor (the first frame, at the moment it arrived) plus the stream's
   * own clock. Frames keep the spacing the camera gave them however late they arrive. Packets that waited in a buffer
   * while this process was busy (a statistics query, a re-index) or the network stalled come in one burst; they used
   * to be stamped by their arrival whenever that was more than 5 s late, which moved them, and the stream after them,
   * by the length of the stall. A new anchor is taken when the PTS itself breaks between two frames (the camera
   * restarted its clock), not for a frame that is late.
   *
   * The recorded time is still kept near the wall clock over days (a camera clock runs fast or slow, the clock of
   * the server is set), by two rules a stall cannot trigger. A frame more than 5 s ahead of the wall clock gets a new
   * anchor at once, as before: waiting makes a frame late, never early. A lag of more than 5 s is corrected only
   * after every frame for a minute has had it, and by the smallest lag among them (so a server clock set forward is
   * followed a minute later, where it was at once): a stall delays frames only for the moment it takes to drain the
   * buffer, and a frame much later than the best of the run, the mark of a stall, starts the minute again.
   */
  private frameTime(pts: number): number {
    const now = Date.now() * 1000;
    const step = this.lastPts === undefined ? 0 : ptsDelta(this.lastPts, pts);
    // Missing pictures during a stall can leave a forward step. Keep the stream clock across
    // these gaps unless the step would put the next frame in the future or break the segment.
    if (step < -PTS_JUMP_TICKS || step > (FRAME_GAP_US / 1000) * 90) this.anchor = undefined;
    this.lastPts = pts;
    if (!this.anchor) {
      this.anchor = { pts, us: now };
      this.late = undefined;
    }
    let delta = ptsDelta(this.anchor.pts, pts);
    // exact, so no frame gets another time by it; without it the difference wraps after 13 hours of one connection
    while (delta >= PTS_HOUR) {
      this.anchor = { pts: (this.anchor.pts + PTS_HOUR) % PTS_WRAP, us: this.anchor.us + 3_600_000_000 };
      delta -= PTS_HOUR;
    }
    const tsUs = this.anchor.us + Math.round((delta / 90) * 1000);
    const lagUs = now - tsUs;
    if (lagUs < -DRIFT_MAX_US) {
      // A burst can already have put the previous picture slightly ahead of the wall clock.
      // Re-anchoring a forward skip to its arrival then makes the keyframe index run backwards.
      const previousUs = tsUs - Math.round((step / 90) * 1000);
      const keepOrder = step > PTS_JUMP_TICKS && previousUs >= now && previousUs - now < DRIFT_MAX_US;
      const adjustedUs = keepOrder ? previousUs + 1 : now;
      this.anchor = { pts, us: adjustedUs };
      this.late = undefined;
      return adjustedUs;
    }
    if (lagUs <= DRIFT_MAX_US) {
      this.late = undefined;
      return tsUs;
    }
    if (!this.late || lagUs - this.late.minUs > DRIFT_MAX_US) {
      this.late = { sinceUs: now, minUs: lagUs };
      return tsUs;
    }
    this.late.minUs = Math.min(this.late.minUs, lagUs);
    if (now - this.late.sinceUs < DRIFT_PERSIST_US) return tsUs;
    const driftUs = this.late.minUs;
    this.anchor.us += driftUs;
    this.late = undefined;
    return tsUs + driftUs;
  }

  /**
   * A keyframe is told by its picture NAL, and cameras send parameter sets and SEI in front of it (an SEI with every
   * frame on Hikvision and Dahua, VPS/SPS/PPS with HEVC) that fill the first TS packet and more. Looking at the first
   * packet alone found no keyframe in such a stream, ever: nothing was recorded while the log looked healthy. So the
   * packets of a frame wait here until its picture NAL has arrived, which for most frames is their first packet; a
   * GOP and a segment still start with the first packet of the keyframe, where the index and the reader expect it.
   */
  private hold(pkt: Buffer, es: Buffer | undefined): void {
    const held = this.held!;
    held.packets.push(pkt);
    const data = es && (held.tail.length ? Buffer.concat([held.tail, es]) : es);
    const keyframe = data ? keyframeStart(data, this.demux.codec!) : undefined;
    if (keyframe !== undefined) this.release(keyframe);
    // bounded: when the video stalls inside such a frame and the sound goes on, the packets must not pile up without end
    else if (held.packets.length >= HELD_MAX_PACKETS) this.release(false);
    // Keep a three-byte start code plus the first HEVC header byte if the second byte is in the next packet.
    else if (data) held.tail = data.subarray(Math.max(0, data.length - 4));
  }

  private release(keyframe: boolean): void {
    const held = this.held;
    if (!held) return;
    this.held = undefined;
    // a hole in the video: the file ends before it (FRAME_GAP_US)
    if (this.segment && held.tsUs !== undefined && held.tsUs - this.segment.endUs > FRAME_GAP_US) this.closeSegmentSoon();
    if (this.gop && held.tsUs !== undefined && held.tsUs - this.gop.lastUs > FRAME_GAP_US) {
      // Never replay the old keyframe and packets on the other side of a stall.
      this.gop = undefined;
      this.ring = [];
    }
    if (keyframe && held.tsUs !== undefined) this.onKeyframe(held.tsUs);
    if (this.gop && held.tsUs !== undefined) this.gop.lastUs = Math.max(this.gop.lastUs, held.tsUs);
    for (const pkt of held.packets) this.keep(pkt);
    if (this.segment && held.tsUs !== undefined) this.segment.endUs = Math.max(this.segment.endUs, held.tsUs);
  }

  private keep(pkt: Buffer): void {
    if (!this.gop) return; // wait for the first keyframe
    this.gop.packets.push(pkt);
    this.gop.bytes += TS_PACKET;
    if (this.segment) this.write(pkt);
  }

  /** Called for every video frame. Says once per recorder that the video has no keyframes: the log looks healthy otherwise. */
  private watchKeyframes(): void {
    if (this.keyframeWarned) return;
    const now = Date.now();
    this.keyframeMs ??= now;
    if (now - this.keyframeMs <= NO_KEYFRAME_WARN_MS) return;
    this.keyframeWarned = true;
    const what = `no keyframe in the video for ${NO_KEYFRAME_WARN_MS / 1000} s: a recording starts and a file is cut only at a keyframe`;
    this.opts.log('warn', `${this.label} ${what} (check the keyframe interval of the camera)`);
  }

  private onKeyframe(tsUs: number): void {
    this.keyframeMs = Date.now();
    if (this.gop) {
      this.ring.push(this.gop);
      const keepUs = Math.max(this.opts.preBufferSec, 1) * 1_000_000 + EVENT_HEADROOM_US;
      while (this.ring.length > 1 && tsUs - this.ring[1].tsUs > keepUs) this.ring.shift();
      // bound memory: never keep more than ~64 MiB of pre-buffer
      let total = this.ring.reduce((n, g) => n + g.bytes, 0);
      while (this.ring.length > 1 && total > 64 * 1024 * 1024) total -= this.ring.shift()!.bytes;
    }
    this.gop = { tsUs, lastUs: tsUs, packets: [], bytes: 0 };

    const wantRecord = this.opts.mode === 'continuous' || tsUs < this.recordingUntilUs;
    if (this.segment) {
      const age = tsUs - this.segment.startUs;
      if (!wantRecord) {
        this.closeSegmentSoon(tsUs);
      } else if (age >= this.opts.segmentSec * 1_000_000) {
        this.closeSegmentSoon(tsUs);
        this.openSegment(tsUs, []);
      } else {
        this.segment.keyframes.push([this.segment.bytes, tsUs]);
      }
    } else if (wantRecord && this.codec) {
      this.startFromBuffer(tsUs, false);
    }
  }

  /** An event can begin and end between two keyframes. Its first keyframe
   * and the video since then are already in memory. Flush those packets
   * once and append new packets directly to the same segment. */
  private tryBufferedStart(): void {
    const current = this.gop;
    if (this.stopped || this.segment || this.opts.mode !== 'event' || !this.codec || !current?.packets.length) return;
    const now = Date.now();
    if (now * 1000 >= this.recordingUntilUs || current.tsUs <= this.lastWrittenGopUs) return;
    if (this.videoMs === undefined || now - this.videoMs > VIDEO_STALL_MS) return;
    this.startFromBuffer(now * 1000, true);
  }

  private startFromBuffer(tsUs: number, includeCurrent: boolean): void {
    const current = this.gop!;
    const fromUs = Math.min(tsUs, this.triggeredAtUs || tsUs) - this.opts.preBufferSec * 1_000_000;
    let first = this.ring.length;
    if (!includeCurrent || fromUs < current.tsUs) {
      // Keep the entire group containing the start of the pre-buffer.
      for (let i = this.ring.length - 1; i >= 0; i--) {
        first = i;
        if (this.ring[i].tsUs <= fromUs) break;
      }
    }
    const backlog = this.opts.mode === 'event' ? this.ring.slice(first).filter((g) => g.tsUs > this.lastWrittenGopUs) : [];
    if (includeCurrent) backlog.push(current);
    this.openSegment(backlog[0]?.tsUs ?? tsUs, backlog);
    if (this.segment) this.triggeredAtUs = 0;
  }

  private openSegment(startUs: number, backlog: Gop[]): void {
    try {
      this.openSegmentUnsafe(startUs, backlog);
    } catch (error) {
      // disk full / unwritable / DB busy: skip this segment, the next keyframe tries again
      this.opts.log('error', `${this.label} cannot open a segment: ${(error as Error).message}`);
      this.opts.onStoreError?.(error);
    }
  }

  private openSegmentUnsafe(startUs: number, backlog: Gop[]): void {
    if (!this.codec || !this.patPacket || !this.pmtPacket) return;
    const day = new Date(startUs / 1000).toISOString().slice(0, 10);
    const dir = join(this.opts.dir, day);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${Math.round(startUs / 1000)}-${this.opts.role}.ts`);
    const stream = createWriteStream(path);
    // without a listener a write error (ENOSPC, EIO) is an uncaught exception that kills the plugin
    stream.on('error', (error) => this.onWriteError(stream, error));
    let id: number;
    try {
      id = this.opts.store.addSegment({
        camera_id: this.opts.cameraId,
        role: this.opts.role,
        start_us: startUs,
        end_us: startUs,
        path,
        bytes: 0,
        codec: this.codec.codec,
        codec_string: this.codec.codecString,
        width: this.codec.width,
        height: this.codec.height,
        video_pid: this.demux.videoPid,
        audio_pid: this.opts.audio ? this.demux.audioPid : -1,
        keyframes: '[]',
      });
    } catch (error) {
      // no row, no segment: the file must not stay open and on disk, or every keyframe adds one more while the database fails
      stream.once('close', () => void rm(path, { force: true }).catch((e: Error) => this.opts.log('error', `${this.label} cannot remove ${path}: ${e.message}`)));
      stream.destroy();
      throw error;
    }
    this.segment = { id, path, stream, startUs, endUs: startUs, bytes: 0, keyframes: [], lastFlush: Date.now() };
    this.write(this.patPacket);
    this.write(this.pmtPacket);
    for (const gop of backlog) {
      this.segment.keyframes.push([this.segment.bytes, gop.tsUs]);
      for (const p of gop.packets) this.write(p);
      this.segment.endUs = Math.max(this.segment.endUs, gop.lastUs);
    }
    if (this.gop && !backlog.includes(this.gop)) this.segment.keyframes.push([this.segment.bytes, this.gop.tsUs]);
    // index the first keyframes now: playback and scrub reaching a brand-new segment (rollover at the
    // live tip) must not see an empty index until the first periodic flush
    this.saveIndex(this.segment);
    this.setRecording(true);
    this.opts.onSegment();
  }

  private onWriteError(stream: NodeJS.WritableStream, error: Error): void {
    this.opts.log('error', `${this.label} write failed: ${error.message}`);
    const seg = this.segment;
    if (seg?.stream !== stream || !seg) return;
    this.segment = undefined;
    this.lastWrittenGopUs = Math.max(this.lastWrittenGopUs, seg.keyframes.at(-1)?.[1] ?? -1);
    try {
      if (seg.keyframes.length) this.opts.store.updateSegment(seg.id, seg.endUs, seg.bytes, JSON.stringify(seg.keyframes));
      else {
        this.opts.store.deleteSegment(seg.id);
        seg.stream.once('close', () => void this.removeFile(seg.path));
      }
    } catch (error) {
      // the row keeps what the last flush wrote. Said once for a run of failures, like the flushes of this file (saveIndex)
      if (!seg.indexFailed) this.opts.log('error', `${this.label} cannot update the index: ${(error as Error).message}`);
      seg.indexFailed = true;
      this.opts.onStoreError?.(error);
    }
    this.setRecording(false);
    this.opts.onSegment();
  }

  private write(pkt: Buffer): void {
    const seg = this.segment!;
    seg.stream.write(pkt);
    seg.bytes += pkt.length;
    const lastKf = seg.keyframes.at(-1);
    if (this.gop) seg.endUs = Math.max(seg.endUs, this.gop.tsUs, lastKf?.[1] ?? 0);
    if (Date.now() - seg.lastFlush > FLUSH_MS) {
      seg.lastFlush = Date.now();
      this.saveIndex(seg);
    }
  }

  /**
   * Writes the index row of an open segment. The database can fail (SQLITE_FULL on a full disk, an I/O error) and
   * this runs in the `data` handler of the stream: an exception there is uncaught and ends the plugin process, and
   * with it the recording of every camera. The file keeps recording and the next flush writes the row again.
   */
  private saveIndex(seg: OpenSegment): void {
    try {
      this.opts.store.updateSegment(seg.id, seg.endUs, seg.bytes, JSON.stringify(seg.keyframes));
      seg.indexFailed = false;
    } catch (error) {
      if (!seg.indexFailed) this.opts.log('error', `${this.label} cannot update the index: ${(error as Error).message}`);
      seg.indexFailed = true;
      this.opts.onStoreError?.(error);
    }
  }

  /**
   * Closes the segment without waiting for it: a rejection nobody awaits ends the process, so a failure is logged here.
   * `nextUs`: the keyframe it is cut at, where its time ends.
   */
  private closeSegmentSoon(nextUs?: number): void {
    const closing = this.closeSegment(nextUs)
      .catch((error: Error) => this.opts.log('error', `${this.label} closing a segment failed: ${error.message}`))
      .finally(() => this.closing.delete(closing));
    this.closing.add(closing);
  }

  private async closeSegment(nextUs?: number): Promise<void> {
    const seg = this.segment;
    if (!seg) return;
    this.segment = undefined;
    if (nextUs !== undefined) seg.endUs = Math.max(seg.endUs, nextUs);
    this.lastWrittenGopUs = Math.max(this.lastWrittenGopUs, seg.keyframes.at(-1)?.[1] ?? -1);
    await new Promise<void>((resolve) => seg.stream.end(() => resolve()));
    let deleted = false;
    try {
      if (seg.keyframes.length === 0) {
        this.opts.store.deleteSegment(seg.id);
        deleted = true;
      } else {
        this.opts.store.updateSegment(seg.id, seg.endUs, seg.bytes, JSON.stringify(seg.keyframes));
      }
    } catch (error) {
      // the recorder goes on: the row keeps what the last flush wrote, the rest of this file is not in the archive
      this.opts.log('error', `${this.label} cannot save the index of ${seg.path}: ${(error as Error).message}`);
      this.opts.onStoreError?.(error);
    }
    if (deleted) await this.removeFile(seg.path);
    if (!this.segment) this.setRecording(false);
    this.opts.onSegment();
  }

  /**
   * The file of a row that was deleted (a file without a keyframe holds nothing that can be played): nothing else
   * knows of it, and it stayed on the disk for good, out of the retention and the quota.
   */
  private removeFile(path: string): Promise<void> {
    return rm(path, { force: true }).catch((error: Error) => this.opts.log('error', `${this.label} cannot remove ${path}: ${error.message}`));
  }

  private setRecording(recording: boolean): void {
    if (this.recording === recording) return;
    this.recording = recording;
    this.opts.onStateChange(recording);
  }

  /** Current open segment id (live tip), if recording. */
  public get liveSegmentId(): number | undefined {
    return this.segment?.id;
  }
}

function tsPayload(pkt: Buffer): Buffer | undefined {
  const afc = (pkt[3] >> 4) & 0x3;
  let p = 4;
  if (afc === 2 || afc === 3) p += 1 + pkt[4];
  if (afc === 0 || afc === 2 || p >= TS_PACKET) return undefined;
  return pkt.subarray(p);
}

/** The payload of a packet that starts a PES. */
function payloadOf(pkt: Buffer): Buffer | undefined {
  const payload = tsPayload(pkt);
  return payload && payload.length >= 9 && payload[0] === 0 && payload[1] === 0 && payload[2] === 1 ? payload : undefined;
}

function readPts(b: Buffer, i: number): number {
  return (b[i] & 0x0e) * 536870912 + (b[i + 1] << 22) + ((b[i + 2] & 0xfe) << 14) + (b[i + 3] << 7) + ((b[i + 4] & 0xfe) >> 1);
}

/** Bound both the time and the bytes of a second reader. An advertised audio PID alone
 * is not a usable soundtrack. Require a real AAC frame and a decodable video keyframe. */
function prepareSound(opts: RecorderOptions, signal: AbortSignal): Promise<{ proc: ChildProcess; head: Buffer }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(opts.ffmpegPath, ffmpegArgs(opts, true), { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let video = false;
    let audio = false;
    const demux = new TsDemuxer(
      (frame) => {
        if (frame.keyframe && demux.codec && probeCodec(frame.data, demux.codec)) video = true;
      },
      undefined,
      () => {
        audio = true;
      },
    );
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', failed);
      proc.stdout.off('data', data);
      proc.off('close', failed);
    };
    const failed = () => {
      cleanup();
      proc.kill('SIGKILL');
      reject(new Error('Audio stream unavailable'));
    };
    const data = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 6 * 1024 * 1024) return failed();
      chunks.push(chunk);
      try {
        demux.push(chunk);
      } catch {
        return failed();
      }
      if (!video || !audio) return;
      cleanup();
      proc.off('error', failed);
      proc.stdout.pause();
      resolve({ proc, head: Buffer.concat(chunks) });
    };
    const timer = setTimeout(failed, 20_000);
    timer.unref();
    signal.addEventListener('abort', failed, { once: true });
    proc.stderr.resume();
    proc.once('error', failed);
    proc.once('close', failed);
    proc.stdout.on('data', data);
  });
}

/**
 * The ffmpeg arguments of a recording. One input: the RTSP restream copied (no go2rtc MPEG-TS at hand). Two: the
 * video of go2rtc's MPEG-TS copied and the camera's sound alone from RTSP turned into AAC (`separateAudio`).
 */
export function ffmpegArgs(opts: Pick<RecorderOptions, 'rtspUrl' | 'tsUrl' | 'audioUrl' | 'audio'>, separateAudio: boolean): string[] {
  const output = ['-f', 'mpegts', '-mpegts_flags', '+resend_headers', '-muxdelay', '0', 'pipe:1'];
  if (separateAudio && opts.tsUrl && opts.audioUrl) {
    // Both live inputs are probed in sequence. Limit discovery on each and bound the mux
    // queue so a silent microphone cannot hold up an entire short video event.
    return [
      '-hide_banner',
      '-loglevel',
      'error',
      '-analyzeduration',
      '500000',
      '-probesize',
      '2097152',
      '-fpsprobesize',
      '4',
      '-i',
      opts.tsUrl,
      '-rtsp_transport',
      'tcp',
      '-timeout',
      '15000000',
      '-analyzeduration',
      '500000',
      '-probesize',
      '262144',
      '-i',
      opts.audioUrl,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0?',
      '-c:v',
      'copy',
      '-c:a',
      'aac',
      '-b:a',
      '64k',
      '-max_interleave_delta',
      '1000000',
      ...output,
    ];
  }
  return [
    '-fflags',
    '+genpts',
    '-hide_banner',
    '-loglevel',
    'error',
    '-rtsp_transport',
    'tcp',
    '-timeout',
    '15000000',
    '-i',
    opts.rtspUrl,
    '-map',
    '0:v:0',
    ...(opts.audio
      ? // `?`: a camera without a microphone still records its video
        ['-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '64k']
      : ['-c', 'copy', '-an']),
    ...output,
  ];
}

/**
 * The MPEG-TS address asked for its sound too. go2rtc gives a reader that names the video alone («&video=all», the
 * address the recorder is given) the video alone, so that no source is started to make AAC for a reader that drops
 * it. With sound on and the stream read here without ffmpeg (go2rtc did not say whether the camera sends sound, or
 * saw none), the sound in the MPEG-TS is what gets recorded: it has to be asked for by name.
 */
export function withSound(tsUrl: string): string {
  try {
    const url = new URL(tsUrl);
    url.searchParams.set('audio', 'all');
    return url.toString();
  } catch {
    return tsUrl;
  }
}

/** go2rtc's probe of the stream behind its MPEG-TS address: what the stream's sources send. */
export function probeUrlOf(tsUrl: string): string | undefined {
  try {
    const url = new URL(tsUrl);
    const src = url.searchParams.get('src');
    if (!src || !url.pathname.endsWith('/stream.ts')) return undefined;
    url.pathname = url.pathname.replace(/stream\.ts$/, 'streams');
    url.search = '';
    url.searchParams.set('src', src);
    url.searchParams.set('video', 'all');
    url.searchParams.set('audio', 'all');
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Whether go2rtc's probe names a sound a source sends ("audio, recvonly, …"); a talk channel ("sendonly") is not one. */
export function sendsAudio(probe: unknown): boolean {
  const producers = (probe as { producers?: unknown } | undefined)?.producers;
  if (!Array.isArray(producers)) return false;
  return producers.some((producer) => {
    const medias = (producer as { medias?: unknown } | undefined)?.medias;
    return Array.isArray(medias) && medias.some((media) => typeof media === 'string' && /^audio,\s*recvonly\b/.test(media));
  });
}

/** A small JSON answer over HTTP(S) (go2rtc's local self-signed certificate), at most 1 MB and 3 s. */
function getJson(url: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const request = u.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = request(u, { method: 'GET', rejectUnauthorized: false, signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]) }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1_000_000) req.destroy(new Error('too big'));
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}
