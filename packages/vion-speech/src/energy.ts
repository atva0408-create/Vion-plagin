import type { VoiceActivity } from './engine.js';

/**
 * Voice activity by loudness over the running noise floor, for the narrow-band sound of a door panel or a phone line
 * (8 kHz G.711 brought to 16 kHz). Silero (engine.voiceActivity) is trained on wide-band speech: on an RV-3430's
 * sound it found one word of a whole sentence at its own threshold, and nothing of a visitor who spoke at the panel
 * (recordings of 2026-12-01 19:53 and 2026-12-02 00:07), while the recognizer read both from the same sound. Here an
 * utterance starts when the sound stays START_DB over the floor for START_MS and ends after END_MS under END_DB, or at
 * MAX_MS; PRE_MS before its start is kept for the recognizer. The floor is a low percentile of the last FLOOR_MS, so a
 * steady hum or a fan is the floor, not speech.
 */
const RATE = 16_000;
const FRAME = 320; // 20 ms
const FLOOR_FRAMES = 250; // 5 s
const FLOOR_PERCENTILE = 0.2;
const START_DB = 10;
const END_DB = 6;
const START_FRAMES = 10; // 200 ms
const END_FRAMES = 30; // 600 ms
const PRE_FRAMES = 15; // 300 ms
const MIN_FRAMES = 13; // 260 ms: shorter is a click
const MAX_FRAMES = 400; // 8 s: the recognizer is not given more at once
/** under this a frame is silence whatever the floor (an idle line reads about -70 dBFS) */
const QUIET_DB = -60;
/** pieces of MAX_FRAMES in a row: past this the loudness is the new floor (a vacuum cleaner, a car), not a voice */
const MAX_CHAINED = 4;

export class EnergyVoiceActivity implements VoiceActivity {
  private pending = new Float32Array(0);
  private levels: number[] = [];
  /** the last frames before an utterance, kept for its start */
  private recent: Float32Array[] = [];
  private current: Float32Array[] | undefined;
  private loudRun = 0;
  private quietRun = 0;
  private chained = 0;
  private ready: Float32Array[] = [];

  accept(samples: Float32Array): void {
    const all = new Float32Array(this.pending.length + samples.length);
    all.set(this.pending);
    all.set(samples, this.pending.length);
    let at = 0;
    for (; at + FRAME <= all.length; at += FRAME) this.frame(all.slice(at, at + FRAME));
    this.pending = all.slice(at);
  }

  utterance(): Float32Array | undefined {
    return this.ready.shift();
  }

  speaking(): boolean {
    return this.current !== undefined;
  }

  flush(): void {
    this.close();
    this.chained = 0;
    this.loudRun = 0;
    this.recent = [];
  }

  private frame(frame: Float32Array): void {
    let sum = 0;
    for (const v of frame) sum += v * v;
    const level = 10 * Math.log10(sum / FRAME + 1e-12);
    const floor = this.floor();

    if (!this.current) {
      // the floor is the sound between utterances: a long phrase must not lift it to its own loudness and cut itself
      this.levels.push(level);
      if (this.levels.length > FLOOR_FRAMES) this.levels.shift();
      this.recent.push(frame);
      if (this.recent.length > PRE_FRAMES + START_FRAMES) this.recent.shift();
      this.loudRun = level > QUIET_DB && level > floor + START_DB ? this.loudRun + 1 : 0;
      if (this.loudRun >= START_FRAMES) {
        this.current = [...this.recent];
        this.recent = [];
        this.quietRun = 0;
      }
      return;
    }
    this.current.push(frame);
    this.quietRun = level < floor + END_DB || level <= QUIET_DB ? this.quietRun + 1 : 0;
    if (this.quietRun >= END_FRAMES) {
      this.chained = 0;
      this.close();
    } else if (this.current.length >= MAX_FRAMES) {
      this.close();
      // still talking: the next piece goes on from here
      if (++this.chained < MAX_CHAINED) this.current = [];
      else {
        // the same loudness for half a minute is the place's sound now
        this.levels = Array<number>(START_FRAMES).fill(level);
        this.chained = 0;
      }
    }
  }

  /** The noise floor: a low level of the last seconds; until there are some, nothing is speech. */
  private floor(): number {
    if (this.levels.length < START_FRAMES) return Number.POSITIVE_INFINITY;
    const sorted = [...this.levels].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * FLOOR_PERCENTILE)]!;
  }

  private close(): void {
    const frames = this.current;
    this.current = undefined;
    this.loudRun = 0;
    if (!frames) return;
    // the silence that ended it is not part of it
    const spoken = frames.slice(0, Math.max(0, frames.length - this.quietRun));
    this.quietRun = 0;
    if (spoken.length - PRE_FRAMES < MIN_FRAMES) return;
    const out = new Float32Array(spoken.length * FRAME);
    spoken.forEach((f, i) => out.set(f, i * FRAME));
    this.ready.push(out);
  }
}

export const ENERGY_VAD_RATE = RATE;
