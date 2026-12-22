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

/** The playback timeline may smooth short pauses. Review uses only actual,
 * half-open spans. Merge overlaps and touching files, never a positive gap. */
export function recordedSpans(runs: RecordingSegment[], from: number, to: number) {
  const clean: RecordingSegment[] = [];
  const sorted = runs.some((r, i) => i > 0 && r.startTime < runs[i - 1].startTime) ? runs.slice().sort((a, b) => a.startTime - b.startTime) : runs;
  for (const run of sorted) {
    const startTime = Math.max(run.startTime, from);
    const endTime = Math.min(run.endTime, to);
    if (!Number.isSafeInteger(startTime) || !Number.isSafeInteger(endTime) || endTime <= startTime) continue;
    const last = clean.at(-1);
    if (last && last.endTime >= startTime) last.endTime = Math.max(last.endTime, endTime);
    else clean.push({ startTime, endTime });
  }
  return clean;
}

export function missingIntervals(spans: RecordingSegment[], from: number, to: number) {
  const gaps: { from: string; to: string; durationMs: number }[] = [];
  let cursor = from;
  const gap = (until: number) => {
    if (until > cursor) gaps.push({ from: new Date(cursor).toISOString(), to: new Date(until).toISOString(), durationMs: until - cursor });
  };
  for (const span of spans) {
    if (span.endTime <= from || span.startTime >= to) continue;
    gap(span.startTime);
    cursor = Math.max(cursor, span.endTime);
  }
  gap(to);
  return gaps;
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

/** Prefer actual activity to the long, often quiet tail of an alarm. Only use
 * hints in the requested time range where the camera has a recording. */
function recordedActivity(v: Visit, event?: RecordedEvent) {
  const segments = (event?.segments ?? [])
    .filter(
      (s) =>
        Number.isSafeInteger(s.firstSeen) &&
        Number.isSafeInteger(s.lastSeen) &&
        s.lastSeen >= s.firstSeen &&
        s.lastSeen >= v.pieces[0].start &&
        s.firstSeen < v.pieces.at(-1)!.end,
    )
    .sort((a, b) => a.firstSeen - b.firstSeen);
  const hits: (Piece & { anchor: number })[] = [];
  // Bound the expensive intersections on heavily fragmented archives. Keep
  // both ends of a long event even when the image budget is much smaller.
  const windows = Math.min(segments.length, 64);
  let first = 0;
  for (let i = 0; i < windows; i++) {
    const s = segments[Math.round((i * (segments.length - 1)) / Math.max(1, windows - 1))];
    while (first < v.pieces.length && v.pieces[first].end <= s.firstSeen) first++;
    let best: Piece | undefined;
    const thumb = s.thumbnailAt;
    for (let j = first; j < v.pieces.length && v.pieces[j].start <= s.lastSeen; j++) {
      const piece = v.pieces[j];
      const start = Math.max(s.firstSeen, piece.start);
      const end = Math.min(s.lastSeen + 1, piece.end);
      if (start >= end) continue;
      if (thumb !== undefined && Number.isSafeInteger(thumb) && start <= thumb && thumb < end) {
        best = { start, end };
        break;
      }
      if (!best || end - start > best.end - best.start) best = { start, end };
    }
    if (!best) continue;
    const anchor = thumb !== undefined && Number.isSafeInteger(thumb) && thumb >= best.start && thumb < best.end ? thumb : Math.floor((best.start + best.end) / 2);
    hits.push({ ...best, anchor });
  }
  return hits;
}

function visitSamples(v: Visit, count: number, event?: RecordedEvent) {
  const activity = recordedActivity(v, event);
  if (!activity.length) return { times: offsets(v.duration, count).map((offset) => instant(v, offset)), focus: undefined };
  let focus: number | undefined;
  const times: number[] = [];
  const budget = Math.max(1, Math.floor(count / 2));
  function add(t: number, limit: number, spacing = 250) {
    if (times.length < limit && times.every((prior) => Math.abs(t - prior) >= spacing)) times.push(t);
  }
  const slots = Math.min(activity.length, budget);
  for (let i = 0; i < slots; i++) {
    const index = Math.round((i * (activity.length - 1)) / Math.max(1, slots - 1));
    add(activity[index].anchor, budget);
  }
  for (const window of activity) add(window.anchor, budget);
  for (const fraction of [0.5, 0.85, 0.15]) {
    for (const { start, end } of activity) add(Math.floor(start + fraction * (end - start)), budget);
  }
  // Pair a detection with nearby frames in the same recorded interval. This
  // is especially useful when the alarm tail runs on for minutes. Prefer a
  // complete sequence over two unrelated neighbours from different visits.
  if (count >= 6) {
    const brackets = times.map((anchor) => {
      const run = v.pieces.find((p) => p.start <= anchor && p.end > anchor)!;
      const before = Math.max(run.start, anchor - 800);
      const after = Math.min(run.end - 1, anchor + 800);
      return { anchor, run, before, after, room: Math.min(anchor - before, after - anchor) };
    });
    const main = brackets.find((b) => b.room >= 500) ?? brackets.sort((a, b) => b.room - a.room)[0];
    if (main) {
      focus = main.anchor;
      for (const t of [main.before, main.after]) {
        if (times.some((v) => v >= main.run.start && v < main.run.end && Math.sign(v - main.anchor) === Math.sign(t - main.anchor) && Math.abs(v - main.anchor) <= 1200))
          continue;
        add(t, count - 1);
      }
    }
  }
  // With many distinct detections, use spare slots for activity ahead of
  // quiet stretches. Leave at least one sample for the end of the visit.
  if (count >= 6) {
    for (const window of activity) add(window.anchor, count - 1);
    if (times.length === count - 1) add(instant(v, offsets(v.duration, 2)[1]), count);
  }
  const fill = (n: number, spacing: number) => {
    for (const offset of offsets(v.duration, n)) add(instant(v, offset), count, spacing);
  };
  if (times.length < count) fill(count - times.length, 250);
  if (times.length < count) fill(count, 125);
  return { times, focus: focus ?? times[0] };
}

export function inspectionPlan(runs: RecordingSegment[], from: number, to: number, events: RecordedEvent[]) {
  runs = recordedSpans(runs, from, to);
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
    for (const time of visitSamples(v, v.count, event).times) samples.set(time, v.eventId);
  }
  const times = [...samples.keys()].sort((a, b) => a - b);
  return { times, samples, overview, recordedMs: whole.duration, intervals: whole.pieces.length };
}

/** Extra context is explicit and bounded by the user's time window. Never label an adjacent
 * clip as the event, even when the entire event is missing or undecodable. */
export function actionPlan(runs: RecordingSegment[], from: number, to: number, event: RecordedEvent, detail = false) {
  runs = recordedSpans(runs, from, to);
  const end = event.endTime ?? to;
  const before = visit(runs, from, Math.min(event.startTime, to));
  const during = visit(runs, Math.max(event.startTime, from), Math.min(end, to), event.id);
  const after = visit(runs, Math.max(from, end), to);
  const whole = visit(runs, from, to);
  const samples = new Map<number, string | undefined>();
  const phases = new Map<number, 'before' | 'during' | 'after'>();
  let focus: number | undefined;
  function add(v: Visit, phase: 'before' | 'during' | 'after', budget: number): void {
    if (!v.duration) return;
    const count = Math.min(budget, Math.max(1, Math.floor(v.duration / 250)));
    const selection = visitSamples(v, count, phase === 'during' ? event : undefined);
    if (phase === 'during') focus = selection.focus;
    for (const t of selection.times) {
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
  // Only recommend neighbours from the very same continuous recording.
  const at = focus;
  const span = at === undefined ? undefined : runs.find((r) => r.startTime <= at && at < r.endTime);
  const close = at !== undefined && span ? times.filter((t) => t >= span.startTime && t < span.endTime && Math.abs(t - at) <= 1500) : [];
  const near = at === undefined ? [] : [close.filter((t) => t < at).at(-1), at, close.find((t) => t > at)].filter((t): t is number => t !== undefined);
  return {
    times,
    samples,
    phases,
    focus,
    near,
    overview: false,
    recordedMs: whole.duration,
    intervals: whole.pieces.length,
    gaps: missingIntervals(runs, Math.max(event.startTime, from), Math.min(end, to)),
    missingDuringMs: Math.max(0, Math.min(end, to) - Math.max(event.startTime, from) - during.duration),
  };
}
