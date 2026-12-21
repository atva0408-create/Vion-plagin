import type { StorageStats } from './types.js';

const DAY_US = 86_400_000_000;
const GB = 1024 ** 3;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Rolling 24-hour windows ending at the observation time. No partial first day, no calendar/DST bias.
 * Count indexed bytes only once, while walking the same snapshot used for the storage overview. */
export class ArchiveSample {
  private buckets = Array<number>(7).fill(0);
  private oldestAge = 0;

  constructor(private readonly nowUs: number) {}

  add(startUs: number, bytes: number): void {
    const age = this.nowUs - startUs;
    if (!Number.isSafeInteger(age) || startUs <= 0 || age < 0 || !(bytes > 0) || !Number.isSafeInteger(bytes)) return;
    this.oldestAge = Math.max(this.oldestAge, age);
    const bucket = Math.floor(age / DAY_US);
    if (bucket < this.buckets.length) this.buckets[bucket] += bytes;
  }

  get days(): number {
    return Math.min(this.buckets.length, Math.floor(this.oldestAge / DAY_US));
  }

  estimate(stats: StorageStats, reservePercent: number): StorageStats['capacity'] {
    if (!this.days || !this.buckets[0] || !(stats.diskTotalGB > 0) || stats.retentionDays <= 0) return undefined;
    const daily = this.buckets.slice(0, this.days).reduce((a, b) => a + b, 0) / GB / this.days;
    const diskRoom = Math.max(0, stats.nvrUsedGB + stats.diskFreeGB - stats.diskTotalGB * reservePercent / 100);
    const byQuota = stats.nvrQuotaGB > 0 && stats.nvrQuotaGB < diskRoom;
    const room = byQuota ? stats.nvrQuotaGB : diskRoom;
    const needed = daily * stats.retentionDays;
    const days = room / daily;
    return {
      sampleDays: this.days,
      writingGBPerDay: round2(daily),
      reservePercent,
      archiveRoomGB: round2(room),
      requiredGB: round2(needed),
      shortfallGB: round2(Math.max(0, needed - room)),
      daysOfSpace: Math.floor(days * 10) / 10,
      archiveDays: Math.floor(Math.min(stats.retentionDays, days) * 10) / 10,
      limitedBy: needed <= room ? 'retention' : byQuota ? 'quota' : 'disk',
    };
  }
}
