// The RV-3430 plays a 435 Hz call-progress tone on its own microphone. Work on 100 ms of PCM at a time.
// Check the adjacent frequencies too: a 440 Hz note by itself puts 40% of its power into the 435 Hz bin.
export class RingTone {
  private readonly coefficients: number[];
  private readonly frame: Float32Array;
  private n = 0;
  private energy = 0;
  private ticks = 0;
  private hits = 0;
  private peak = 0;
  private quiet = 0;
  private start = 0;
  private previous = -Infinity;
  private activeUntil = -Infinity;

  constructor(rate: number) {
    this.coefficients = [435, 430, 440].map((hz) => 2 * Math.cos((2 * Math.PI * hz) / rate));
    this.frame = new Float32Array(rate / 10);
  }

  /** Goertzel power of one frequency in the current frame. */
  private power(coefficient: number): number {
    let a = 0;
    let b = 0;
    for (const sample of this.frame) {
      const current = sample + coefficient * a - b;
      b = a;
      a = current;
    }
    return a * a + b * b - coefficient * a * b;
  }

  private toneFraction(): number {
    if (this.energy < this.n * 0.000002) return 0;
    const [center, low, high] = this.coefficients;
    const power = this.power(center);
    const fraction = (2 * power) / (this.n * this.energy);
    if (fraction < 0.18 || power <= 1.2 * Math.max(this.power(low), this.power(high))) return 0;
    return fraction;
  }

  push(samples: Float32Array): boolean {
    let ring = false;
    for (const sample of samples) {
      this.frame[this.n++] = sample;
      this.energy += sample * sample;
      if (this.n < this.frame.length) continue;
      const hit = this.toneFraction();
      this.n = this.energy = 0;
      this.ticks++;
      if (hit) {
        this.quiet = 0;
        if (this.hits === 0) this.start = this.ticks;
        this.peak = Math.max(this.peak, hit);
        this.hits++;
        continue;
      }
      // The panel's echo can obscure up to 300 ms in the middle of a pulse. Wait for its end.
      if (++this.quiet !== 4) continue;
      const hits = this.hits;
      const narrow = this.peak >= 0.35 && this.ticks - this.start <= 16;
      this.hits = this.peak = 0;
      if (!narrow || hits < 2) continue;
      // Short remnants can prolong a known ring but must never initiate a new conversation.
      if (this.ticks <= this.activeUntil) {
        this.activeUntil = this.ticks + 150;
        continue;
      }
      if (hits < 3) continue;
      const gap = this.start - this.previous;
      this.previous = this.start;
      if (gap >= 23 && gap <= 34) {
        ring = true;
        this.activeUntil = this.ticks + 150;
      }
    }
    return ring;
  }
}
