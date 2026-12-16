// The RV-3430 plays a 435 Hz call-progress tone on its own microphone. Work on 100 ms of PCM at a time.
// Check the adjacent frequencies too: a 440 Hz note by itself puts 40% of its power into the 435 Hz bin.
export class RingTone {
  private readonly coefficients: number[];
  private readonly frame: Float32Array;
  private n = 0;
  private energy = 0;
  private ticks = 0;
  private hits = 0;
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

  private matches(): boolean {
    if (this.energy < this.n * 0.000002) return false;
    const [center, low, high] = this.coefficients;
    const power = this.power(center);
    return 2 * power > this.n * this.energy * 0.28 && power > 1.2 * Math.max(this.power(low), this.power(high));
  }

  push(samples: Float32Array): boolean {
    let ring = false;
    for (const sample of samples) {
      this.frame[this.n++] = sample;
      this.energy += sample * sample;
      if (this.n < this.frame.length) continue;
      const hit = this.matches();
      this.n = this.energy = 0;
      this.ticks++;
      if (hit) {
        this.quiet = 0;
        if (this.hits === 0) this.start = this.ticks;
        this.hits++;
        continue;
      }
      // Wait for the end of BOTH pulses. Tolerate one masked frame in a 300–1300 ms pulse.
      if (++this.quiet !== 2) continue;
      const valid = this.hits >= 3 && this.ticks - this.start <= 14;
      this.hits = 0;
      if (!valid) continue;
      const gap = this.start - this.previous;
      this.previous = this.start;
      // The panel repeats for up to a minute. Extend even when intervening pulses were masked.
      const active = this.ticks <= this.activeUntil;
      if (!active && gap >= 23 && gap <= 34) ring = true;
      if (active || ring) this.activeUntil = this.ticks + 150;
    }
    return ring;
  }
}
