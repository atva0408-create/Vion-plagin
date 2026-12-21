// i18n-skip-file: timestamps for the assistant's visual review of a recording.
import type { RecordedEvent, RecordingSegment } from './types.js';

export const OVERVIEW_EVENTS = 8;
const MAX_PICTURES = 12;

interface Piece {
  start: number;
  end: number;
}

interface Visit {
  eventId?: string;
  pieces: Piece[];
  duration: number;
  count: number;
}

/** Work in recorded time. With motion recording a minute of video can be spread across hours of wall time. */
function visit(runs: RecordingSegment[], from: number, to: number, eventId?: string): Visit {
  const pieces: Piece[] = [];
  let duration = 0;
  for (const run of runs) {
    const start = Math.max(run.startTime, from, pieces.at(-1)?.end ?? from);
    const end = Math.min(run.endTime, to);
    if (start >= end) continue;
    pieces.push({ start, end });
    duration += end - start;
  }
  return { eventId, pieces, duration, count: 1 };
}

function instant(v: Visit, offset: number): number {
  for (const { start, end } of v.pieces) {
    if (offset < end - start) return start + offset;
    offset -= end - start;
  }
  return v.pieces.at(-1)!.end - 1;
}

/** Show entries as well as an evenly spaced sequence. The first frame often shows an empty scene.
 * The last few packets at the end of an active file may not be decodable yet. */
function offsets(duration: number, count: number): number[] {
  const last = Math.max(0, duration - Math.min(700, Math.ceil(duration / 5)));
  const early = Math.min(8_000, Math.floor(last / 3));
  if (count === 1) return [early];
  if (count === 2) return [early, last];
  const extra = duration > 90_000 && count >= 4 ? (count >= 8 ? [early, last - early] : [early]) : [];
  const steps = count - extra.length - 1;
  return [...extra, ...Array.from({ length: steps + 1 }, (_, i) => Math.round((i * last) / steps))];
}

export function inspectionPlan(runs: RecordingSegment[], from: number, to: number, events: RecordedEvent[]) {
  const whole = visit(runs, from, to);
  const visits = events
    .slice(0, OVERVIEW_EVENTS)
    .map((event) => visit(runs, Math.max(event.startTime, from), Math.min(event.endTime ?? to, to), event.id))
    .filter((v) => v.duration > 0);
  const overview = visits.length > 0;
  if (!overview && whole.duration) visits.push(whole);
  // Give each visit a chance, then spend the remaining pictures on the widest unsampled intervals.
  for (let i = visits.length; i < MAX_PICTURES; i++) {
    const next = visits.filter((v) => v.duration / v.count >= 250).sort((a, b) => b.duration / b.count - a.duration / a.count)[0];
    if (!next) break;
    next.count++;
  }
  const samples = new Map<number, string | undefined>();
  for (const v of visits) {
    for (const offset of offsets(v.duration, v.count)) samples.set(instant(v, offset), v.eventId);
  }
  const times = [...samples.keys()].sort((a, b) => a - b);
  return { times, samples, overview, recordedMs: whole.duration, intervals: whole.pieces.length };
}

/** Extra context is explicit and bounded by the user's time window. Never label an adjacent
 * clip as the event, even when the entire event is missing or undecodable. */
export function actionPlan(runs: RecordingSegment[], from: number, to: number, event: RecordedEvent) {
  const end = event.endTime ?? to;
  const before = visit(runs, from, Math.min(event.startTime, to));
  const during = visit(runs, Math.max(event.startTime, from), Math.min(end, to), event.id);
  const after = visit(runs, Math.max(from, end), to);
  const whole = visit(runs, from, to);
  const samples = new Map<number, string | undefined>();
  const phases = new Map<number, 'before' | 'during' | 'after'>();
  function add(v: Visit, phase: 'before' | 'during' | 'after', budget: number): void {
    if (!v.duration) return;
    const count = Math.min(budget, Math.max(1, Math.floor(v.duration / 250)));
    for (const offset of offsets(v.duration, count)) {
      const t = instant(v, offset);
      samples.set(t, v.eventId);
      phases.set(t, phase);
    }
  }
  add(before, 'before', 2);
  add(after, 'after', 2);
  add(during, 'during', MAX_PICTURES - samples.size);
  const times = [...samples.keys()].sort((a, b) => a - b);
  return { times, samples, phases, overview: false, recordedMs: whole.duration, intervals: whole.pieces.length,
    missingDuringMs: Math.max(0, Math.min(end, to) - Math.max(event.startTime, from) - during.duration) };
}
