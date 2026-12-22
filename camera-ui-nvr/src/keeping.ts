import type { SegmentRow, Store } from './store.js';

const DAY_US = 86_400_000_000;

/** The streams a camera can be recorded in, the best picture first. */
export const STREAMS = ['high', 'mid', 'low'] as const;

/** Around a favourite: its recording is played from a little before it to a little after. */
const FAVORITE_MARGIN_MS = 15_000;

/** What of a file may be missing in the lighter stream of the same time: each stream ends its files at its own keyframe. */
const UNCOVERED_US = 5_000_000;

type File = Pick<SegmentRow, 'camera_id' | 'role' | 'start_us' | 'end_us'>;

/**
 * How long each file of the archive is kept. `days`: the recordings of every camera. `own`: a camera with days of its
 * own. `fullDays`: the streams above the lightest one of the camera go after this many days where a lighter one has the
 * same time, so the same disk reaches further back; 0 keeps them as long as the rest.
 */
export class Periods {
  constructor(
    private readonly store: Pick<Store, 'covered'>,
    public readonly days: number,
    public readonly fullDays: number,
    private readonly own: ReadonlyMap<string, number>,
    private readonly nowUs: number,
  ) {}

  /** Every file is kept for the same time: the oldest of the archive are the first to go, whatever they are of. */
  public get even(): boolean {
    return !(this.fullDays > 0 && this.fullDays < Math.max(this.days, ...this.own.values())) && [...this.own.values()].every((days) => days === this.days);
  }

  public ofCamera(cameraId: string): number {
    return this.own.get(cameraId) ?? this.days;
  }

  /** The days of the better picture of a camera; its whole period when nothing is to go earlier. */
  public ofFull(cameraId: string): number {
    const days = this.ofCamera(cameraId);
    return this.fullDays > 0 ? Math.min(this.fullDays, days) : days;
  }

  public cutoffUs(cameraId: string): number {
    return this.nowUs - this.ofCamera(cameraId) * DAY_US;
  }

  public fullCutoffUs(cameraId: string): number {
    return this.nowUs - this.ofFull(cameraId) * DAY_US;
  }

  /** Whether the time of a file is in a lighter stream too: without it nothing of the time would be left. */
  public hasLighter(file: File): boolean {
    const lighter = STREAMS.slice(STREAMS.indexOf(file.role as (typeof STREAMS)[number]) + 1);
    return lighter.some((role) => this.store.covered(file.camera_id, role, file.start_us, file.end_us, UNCOVERED_US));
  }

  /** Past the days it is kept: of its camera, or of the better picture when a lighter one stays. */
  public over(file: File): boolean {
    if (file.end_us < this.cutoffUs(file.camera_id)) return true;
    return file.role !== 'low' && file.end_us < this.fullCutoffUs(file.camera_id) && this.hasLighter(file);
  }

  /**
   * How much of its time a file has had, 1 at the end of it. When room is needed the file furthest along goes first:
   * by age alone the camera meant to be kept for two months was the first to lose its recordings to the others.
   */
  public share(file: File): number {
    const full = this.ofFull(file.camera_id);
    const days = this.ofCamera(file.camera_id);
    const kept = file.role !== 'low' && full < days && this.hasLighter(file) ? full : days;
    return (this.nowUs - file.start_us) / (kept * DAY_US);
  }
}

/** When something was marked as a favourite on each camera: its own time and a little around it, in order. */
export class FavoriteTimes {
  private readonly byCamera = new Map<string, { fromUs: number; toUs: number }[]>();

  constructor(spans: Iterable<{ camera_id: string; start_ms: number; end_ms: number | null }>, nowMs: number) {
    for (const span of spans) {
      const list = this.byCamera.get(span.camera_id) ?? [];
      list.push({ fromUs: (span.start_ms - FAVORITE_MARGIN_MS) * 1000, toUs: ((span.end_ms ?? nowMs) + FAVORITE_MARGIN_MS) * 1000 });
      this.byCamera.set(span.camera_id, list);
    }
  }

  public has(file: File): boolean {
    return this.byCamera.get(file.camera_id)?.some((span) => span.fromUs < file.end_us && span.toUs > file.start_us) === true;
  }
}
