/**
 * The sound source: the panel's microphone through go2rtc and ffmpeg — the pipe of door_session.py: the talk
 * stream of the panel as flac inside mp4, decoded to 8 kHz mono s16le, windowed at 100 ms, each window's RMS
 * against the adaptive baseline (the median of the recent windows); a sound that stays loud for sustainMs
 * rings. The pipeline dies with the stream and is reopened; the spawner is injectable for the specs.
 */
import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';

import type { RingSourceHandle } from './ring.js';
import type { SoundOptions } from './types.js';

const WINDOW_BYTES = 1600; // 800 samples of s16le at 8 kHz — 100 ms
const RECONNECT_MS = 2000;
const DEFAULT_GO2RTC = 'https://127.0.0.1:2000';

export interface SpawnedPipeline {
  stdout: AsyncIterable<Buffer> | NodeJS.ReadableStream;
  kill(): void;
}

export class SoundRingSource implements RingSourceHandle {
  private running = false;
  private child: SpawnedPipeline | null = null;
  private timer: NodeJS.Timeout | null = null;
  private levels: number[] = [];
  private loudSince: number | null = null;
  private readonly now: () => number;

  constructor(
    private readonly options: SoundOptions,
    private readonly onRing: (info?: string) => void,
    now?: () => number,
  ) {
    this.now = now ?? Date.now;
  }

  async start(): Promise<void> {
    this.running = true;
    this.levels = [];
    this.loudSince = null;
    this.pump();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.child?.kill();
    this.child = null;
  }

  private pump(): void {
    if (!this.running) return;
    const child = (this.options.spawn ?? defaultSpawn)(this.command());
    this.child = child;
    void this.read(child);
  }

  /** The pipeline of door_session: curl the go2rtc stream, ffmpeg it to raw s16le on stdout. */
  private command(): string {
    const o = this.options;
    const url = `${o.go2rtc ?? DEFAULT_GO2RTC}/api/stream.mp4?src=${encodeURIComponent(o.stream ?? 'talk')}&mp4=flac`;
    return `curl -sk -N '${url}' | ${o.ffmpeg ?? 'ffmpeg'} -hide_banner -loglevel error -i pipe:0 -ac 1 -ar 8000 -f s16le -`;
  }

  private async read(child: SpawnedPipeline): Promise<void> {
    let carry: Buffer = Buffer.alloc(0);
    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        if (!this.running) break;
        carry = carry.length ? Buffer.concat([carry, chunk]) : Buffer.from(chunk);
        while (carry.length >= WINDOW_BYTES) {
          const window = carry.subarray(0, WINDOW_BYTES);
          carry = carry.subarray(WINDOW_BYTES);
          this.feed(rmsOf(window));
        }
      }
    } catch {
      // the pipeline died; the reconnect below takes care of it
    }
    if (!this.running) return;
    try {
      child.kill();
    } catch {
      // already gone
    }
    this.child = null;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, RECONNECT_MS);
    this.timer.unref();
  }

  private feed(rms: number): void {
    const o = this.options;
    const levels = o.levels ?? 300;
    const floor = o.thresholdFloor ?? 500;
    const factor = o.thresholdFactor ?? 6;
    const baseDefault = o.baseDefault ?? 80;
    const sustainMs = o.sustainMs ?? 300;
    const base = this.levels.length > 20 ? medianOf(this.levels) : baseDefault;
    this.levels = [...this.levels, rms].slice(-levels);
    const now = this.now();
    if (rms > Math.max(factor * base, floor)) {
      this.loudSince = this.loudSince ?? now;
      if (now - this.loudSince >= sustainMs) {
        this.loudSince = null;
        this.onRing(`rms ${rms.toFixed(0)} (usual ${base.toFixed(0)})`);
      }
    } else {
      this.loudSince = null;
    }
  }
}

function rmsOf(window: Buffer): number {
  let sum = 0;
  const n = Math.floor(window.length / 2);
  for (let i = 0; i < n; i++) {
    const v = window.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / Math.max(n, 1));
}

function medianOf(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function defaultSpawn(command: string): SpawnedPipeline {
  const child = spawn('sh', ['-c', command], { stdio: ['ignore', 'pipe', 'ignore'] });
  return {
    stdout: child.stdout ?? Readable.from([]),
    kill: () => {
      child.kill();
    },
  };
}
