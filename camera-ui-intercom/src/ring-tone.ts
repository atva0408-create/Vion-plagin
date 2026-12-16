// The RV-3430 plays a call-progress tone on its own microphone. Some calls have a short
// 435–438 Hz onset followed by a much stronger 470 Hz tail. Work on 100 ms of PCM at a time.
export class RingTone {
  private readonly coefficients: number[];
  private readonly frame: Float32Array;
  private n = 0;
  private energy = 0;
  private ticks = 0;
  private hits = 0;
  private peak = 0;
  private onset = 0;
  private onsetPeak = 0;
  private tail = 0;
  private tailPeak = 0;
  private quiet = 0;
  private start = 0;
  private previous = -Infinity;
  private activeUntil = -Infinity;

  constructor(rate: number) {
    this.coefficients = [435, 430, 440, 470, 460, 480].map((hz) => 2 * Math.cos((2 * Math.PI * hz) / rate));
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

  private observe(): boolean {
    if (this.energy < this.n * 0.000002) return false;
    const [center, low, high, tail, below, above] = this.coefficients;
    const scale = 2 / (this.n * this.energy);
    const power = this.power(center);
    const fraction = power * scale;
    if (fraction >= 0.18) {
      const left = this.power(low);
      const right = this.power(high);
      // Keep the original narrow check for a single pitch. A 440 Hz note leaks
      // about 40% of its power into the 435 Hz bin and must never suffice.
      if (power > 1.2 * Math.max(left, right)) {
        this.hits++;
        this.peak = Math.max(this.peak, fraction);
      }
      if (power > 1.2 * left && power > 0.48 * right) {
        if (!this.tail) {
          this.onset++;
          this.onsetPeak = Math.max(this.onsetPeak, fraction);
        }
        return true;
      }
    }
    if (this.onset < 2 || this.ticks - this.start > 10) return false;
    const end = this.power(tail);
    if (end * scale < 0.18 || end <= 1.2 * Math.max(this.power(below), this.power(above))) return false;
    this.tail++;
    this.tailPeak = Math.max(this.tailPeak, end * scale);
    return true;
  }

  push(samples: Float32Array): boolean {
    let ring = false;
    for (const sample of samples) {
      this.frame[this.n++] = sample;
      this.energy += sample * sample;
      if (this.n < this.frame.length) continue;
      const first = !this.onset;
      this.ticks++;
      const hit = this.observe();
      this.n = this.energy = 0;
      if (hit) {
        this.quiet = 0;
        if (first) this.start = this.ticks;
        continue;
      }
      // The panel's echo can obscure up to 300 ms in the middle of a pulse. Wait for its end.
      if (++this.quiet !== 4) continue;
      const hits = this.hits;
      const narrow = this.peak >= 0.35 && hits >= 2;
      const paired = this.onset >= 2 && this.onsetPeak >= 0.35 && this.tail >= 2 && this.tailPeak >= 0.35;
      this.hits = this.peak = 0;
      this.onset = this.onsetPeak = this.tail = this.tailPeak = 0;
      if ((!narrow && !paired) || this.ticks - this.start > 16) continue;
      // Short remnants can prolong a known ring but must never initiate a new conversation.
      if (this.ticks <= this.activeUntil) {
        this.activeUntil = this.ticks + 150;
        continue;
      }
      if (!paired && hits < 3) continue;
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
