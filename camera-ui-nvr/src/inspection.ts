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

/** Alarm tails can outlast the actual activity by a minute. Sample the recorded part of
 * detections first, keeping the rest of the budget for context and unlabelled actions.
 * A timestamp is a sampling hint only. It never certifies what the picture shows. */
function visitSamples(v: Visit, count: number, event?: RecordedEvent) {
  const anchors: number[] = [];
  const budget = Math.max(1, Math.floor(count / 2));
  const segments = event?.segments ?? [];
  const activity: Piece[] = [];
  const add = (time: number) => {
    if (anchors.length < budget && anchors.every((prior) => Math.abs(time - prior) >= 250)) anchors.push(time);
  };
  if (segments.length) {
    // Limit both the number of ranges and work over fragmented archives. Keep the latest activity too.
    const windows = Math.min(segments.length, 32);
    for (let i = 0; i < windows; i++) {
      const s = segments[Math.round((i * (segments.length - 1)) / Math.max(1, windows - 1))];
      if (!Number.isSafeInteger(s.firstSeen) || !Number.isSafeInteger(s.lastSeen) || s.lastSeen < s.firstSeen) continue;
      const thumb = s.thumbnailAt;
      let best: Piece | undefined;
      for (const piece of v.pieces) {
        if (piece.start > s.lastSeen) break;
        const start = Math.max(s.firstSeen, piece.start);
        const end = Math.min(s.lastSeen + 1, piece.end);
        if (start >= end) continue;
        if (thumb !== undefined && Number.isSafeInteger(thumb) && start <= thumb && thumb < end) {
          add(thumb);
          best = { start, end };
          break;
        }
        if (!best || end - start > best.end - best.start) best = { start, end };
      }
      if (!best) continue;
      activity.push(best);
      if (thumb === undefined || !Number.isSafeInteger(thumb) || thumb < best.start || thumb >= best.end) add(Math.floor((best.start + best.end) / 2));
      if (anchors.length === budget) break;
    }
    for (const fraction of [0.5, 0.85, 0.15]) {
      for (const { start, end } of activity) add(Math.floor(start + fraction * (end - start)));
    }
  }
  if (!anchors.length) return offsets(v.duration, count).map((offset) => instant(v, offset));
  const times = [...anchors];
  const fill = (n: number, spacing: number) => {
    for (const offset of offsets(v.duration, n)) {
      if (times.length >= count) break;
      const t = instant(v, offset);
      if (times.every((prior) => Math.abs(t - prior) >= spacing)) times.push(t);
    }
  };
  if (times.length < count) fill(count - times.length, 250);
  if (times.length < count) fill(count, 125);
  return times;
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
    const event = v.eventId ? events.find((e) => e.id === v.eventId) : undefined;
    for (const time of visitSamples(v, v.count, event)) samples.set(time, v.eventId);
  }
  const times = [...samples.keys()].sort((a, b) => a - b);
  return { times, samples, overview, recordedMs: whole.duration, intervals: whole.pieces.length };
}

/** Extra context is explicit and bounded by the user's time window. Never label an adjacent
 * clip as the event, even when the entire event is missing or undecodable. */
export function actionPlan(runs: RecordingSegment[], from: number, to: number, event: RecordedEvent, detail = false) {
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
    for (const t of visitSamples(v, count, phase === 'during' ? event : undefined)) {
      samples.set(t, v.eventId);
      phases.set(t, phase);
    }
  }
  if (!detail) {
    add(before, 'before', 2);
    add(after, 'after', 2);
  }
  add(during, 'during', detail ? 1 : MAX_PICTURES - samples.size);
  const times = [...samples.keys()].sort((a, b) => a - b);
  return { times, samples, phases, overview: false, recordedMs: whole.duration, intervals: whole.pieces.length,
    missingDuringMs: Math.max(0, Math.min(end, to) - Math.max(event.startTime, from) - during.duration) };
}
