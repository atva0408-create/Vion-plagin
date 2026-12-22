import type { StorageStats } from './types.js';

const DAY_US = 86_400_000_000;
const GB = 1024 ** 3;
/** The most full days the pace of the recording is taken from. */
const SAMPLE_DAYS = 7;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** What makes the days of the archive uneven (keeping.ts); none of it: every file stays `stats.retentionDays`. */
export interface KeepingPlan {
  /** the days of the better picture, 0 the whole period */
  fullDays?: number;
  /** cameras with days of their own */
  own?: ReadonlyMap<string, number>;
  /** the part of what a camera writes that goes after `fullDays` */
  fullShare?: ReadonlyMap<string, number>;
  /** GB kept for favourites: room the rest does not have */
  favoritesGB?: number;
}

/** Rolling 24-hour windows ending at the observation time. No partial first day, no calendar/DST bias.
 * Count indexed bytes only once, while walking the same snapshot used for the storage overview. */
export class ArchiveSample {
  private readonly cameras = new Map<string, number[]>();
  private oldestAge = 0;

  constructor(private readonly nowUs: number) {}

  add(startUs: number, bytes: number, cameraId = ''): void {
    const age = this.nowUs - startUs;
    if (!Number.isSafeInteger(age) || startUs <= 0 || age < 0 || !(bytes > 0) || !Number.isSafeInteger(bytes)) return;
    this.oldestAge = Math.max(this.oldestAge, age);
    const bucket = Math.floor(age / DAY_US);
    if (bucket >= SAMPLE_DAYS) return;
    let buckets = this.cameras.get(cameraId);
    if (!buckets) this.cameras.set(cameraId, (buckets = Array<number>(SAMPLE_DAYS).fill(0)));
    buckets[bucket] += bytes;
  }

  get days(): number {
    return Math.min(SAMPLE_DAYS, Math.floor(this.oldestAge / DAY_US));
  }

  estimate(stats: StorageStats, reservePercent: number, plan: KeepingPlan = {}): StorageStats['capacity'] {
    const today = [...this.cameras.values()].reduce((sum, buckets) => sum + buckets[0], 0);
    if (!this.days || !today || !(stats.diskTotalGB > 0) || stats.retentionDays <= 0) return undefined;
    let daily = 0;
    let needed = 0;
    for (const [id, buckets] of this.cameras) {
      const kept = plan.own?.get(id) ?? stats.retentionDays;
      const full = plan.fullDays && plan.fullDays < kept ? plan.fullDays : kept;
      const share = full < kept ? (plan.fullShare?.get(id) ?? 0) : 0;
      // only the days that still have everything the camera wrote: past them the better picture is gone already
      const days = Math.max(1, Math.min(this.days, Math.floor(share ? full : kept)));
      const written = buckets.slice(0, days).reduce((a, b) => a + b, 0) / GB / days;
      daily += written;
      needed += written * (share * full + (1 - share) * kept);
    }
    const favorites = plan.favoritesGB ?? 0;
    const diskRoom = Math.max(0, stats.nvrUsedGB + stats.diskFreeGB - (stats.diskTotalGB * reservePercent) / 100);
    const byQuota = stats.nvrQuotaGB > 0 && stats.nvrQuotaGB < diskRoom;
    const room = Math.max(0, (byQuota ? stats.nvrQuotaGB : diskRoom) - favorites);
    // the days the disk holds of an archive kept like this one: short of room every file goes sooner by the same part
    const days = (stats.retentionDays * room) / needed;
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
