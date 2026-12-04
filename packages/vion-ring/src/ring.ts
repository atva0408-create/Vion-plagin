/**
 * The ring watch: one owner of the question «was a button pressed», over every source that can say it — the
 * microphone sound of the panel through go2rtc, the panel's own Gwell frames on the P2P session, and an HTTP
 * hook the panel's scripts press. The semantics are door_session's: a ring holds the next ones off for a
 * while, because the call lasts and the agent's voice comes back through the same microphone.
 */
import { GwellRingSource } from './gwell.js';
import { HookSource } from './hook.js';
import { SoundRingSource } from './sound.js';
import type { RingListener, RingSourceId, RingWatcherOptions, SoundOptions } from './types.js';

/** A source the watcher can run; each one says «ring» through its callback. */
export interface RingSourceHandle {
  start(): Promise<void>;
  stop(): Promise<void>;
}

const DEFAULT_HOLD_OFF_MS = 90_000;
const DEFAULT_GO2RTC = 'https://127.0.0.1:2000';

export class RingWatcher {
  private readonly listener: RingListener;
  private readonly now: () => number;
  private readonly holdOffMs: number;
  private lastRing = 0;
  private rings = 0;
  private suppressed = 0;
  private sources: RingSourceHandle[] = [];
  private started = false;

  constructor(private readonly options: RingWatcherOptions) {
    this.listener = options.listener;
    this.now = options.now ?? Date.now;
    this.holdOffMs = options.holdOffMs ?? DEFAULT_HOLD_OFF_MS;
  }

  /** The rings that went through; and the ones the hold-off swallowed. */
  get ringCount(): number {
    return this.rings;
  }

  get suppressionCount(): number {
    return this.suppressed;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const { sound, gwell, hook } = this.options;
    if (sound !== false) this.sources.push(new SoundRingSource(this.soundOptions(sound), (info) => this.ring('sound', info)));
    if (gwell !== false) {
      this.sources.push(
        new GwellRingSource(
          gwell!,
          (info) => this.ring('gwell', info),
          (devId) => this.listener.calling?.(devId),
          (ok, reason) => this.listener.online?.(ok, reason),
        ),
      );
    }
    if (hook !== false) this.sources.push(new HookSource(hook!, (info) => this.ring('hook', info)));
    await Promise.all(
      this.sources.map((s) => s.start().catch((error: unknown) => this.listener.online?.(false, error instanceof Error ? error.message : String(error)))),
    );
  }

  async stop(): Promise<void> {
    this.started = false;
    const sources = this.sources;
    this.sources = [];
    for (const s of sources) {
      try {
        await s.stop();
      } catch {
        // a source that will not stop is not worth the shutdown
      }
    }
  }

  /** A ring from whoever saw it — the hold-off applies to every source alike. */
  ring(source: RingSourceId, info?: string): void {
    const at = this.now();
    if (at - this.lastRing < this.holdOffMs) {
      this.suppressed++;
      return;
    }
    this.lastRing = at;
    this.rings++;
    this.listener.ring({ source, at, info });
  }

  /** The ring of anything else — a script, a hand, another system. */
  trigger(info?: string): void {
    this.ring('manual', info);
  }

  private soundOptions(sound: SoundOptions | undefined): SoundOptions {
    return { go2rtc: DEFAULT_GO2RTC, ffmpeg: 'ffmpeg', shell: 'sh', ...sound };
  }
}
