// Camera-local, rolling baseline. Never fit the reference distribution on the period being reported.
import { setImmediate as yieldToRecorder } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';
import { learnRoutes, movementOf, routeReasons } from './route-patterns.js';
import type { Movement } from './route-patterns.js';

const DAY = 86_400_000;
const PAGE = 64;
export interface ReviewWindow {
  cameras: { id: string; name: string }[];
  from: number;
  to: number;
  timezone: string;
  unusualOnly: boolean;
}

interface Observation {
  id: string;
  cameraId: string;
  camera: string;
  start: number;
  end: number;
  anchor: number;
  type: string;
  date: string;
  slot: number;
  level: string;
  favorite: boolean;
  movement?: Movement;
}

export interface Highlight extends Observation {
  reasons: string[];
  score: number;
  unusual: boolean;
}

interface Row {
  cursor: number;
  id: string;
  start_ms: number;
  end_ms: number;
  favorite: number;
  info: string | null;
}

interface Rating {
  eventId: string;
  rating: 'routine' | 'important';
}

const feedbackKey = (cameraId: string) => 'review-feedback.v1.' + cameraId;

function ratings(db: DatabaseSync, id: string): Rating[] {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(feedbackKey(id));
  return row ? JSON.parse(String(row.value)) : [];
}

export function rateEvent(db: DatabaseSync, eventId: string, rating: string, preview: boolean, cameras: ReviewWindow['cameras']) {
  const row = db.prepare("SELECT camera_id,start_ms FROM events WHERE id=? AND state='ended'").get(eventId);
  const camera = cameras.find((c) => c.id === row?.camera_id);
  if (!camera || !row || !['routine', 'important', 'clear'].includes(rating)) return { error: 'Choose a recorded event and routine, important or clear.' };
  const details = {
    action: 'recap_feedback', camera: camera.name, time: new Date(Number(row.start_ms)).toISOString(),
    eventId, rating, scope: 'Shared recap ranking only',
  };
  if (preview) return { content: { preview: details } };
  const list = ratings(db, camera.id).filter((entry) => entry.eventId !== eventId);
  if (rating === 'routine' || rating === 'important') list.unshift({ eventId, rating });
  db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run(feedbackKey(camera.id), JSON.stringify(list.slice(0, 256)));
  return { content: details };
}

// Ratings change ordering only. Never suppress a rule alert, change the detector, or fit on the period under review.
function priorityFor(history: Observation[], feedback: Rating[]) {
  const votes = new Map(feedback.map((f) => [f.eventId, f.rating]));
  const examples = history.filter((e) => votes.has(e.id));
  return (event: Observation) => {
    if (event.level !== 'green') return;
    const direct = votes.get(event.id);
    if (direct) return { rating: direct, days: 0 };
    const matching = new Set<string>();
    let rating: Rating['rating'] | undefined;
    for (const e of examples) {
      if (event.type !== e.type || event.slot !== e.slot) continue;
      const ratio = (event.end - event.start) / (e.end - e.start);
      if (ratio < 0.6 || ratio > 1.65) continue;
      const a = event.movement;
      const b = e.movement;
      if (!a || a.label !== b?.label) continue;
      if (Math.hypot(a.fromX - b.fromX, a.fromY - b.fromY, a.toX - b.toX, a.toY - b.toY) > 0.23) continue;
      const choice = votes.get(e.id)!;
      if (rating && choice !== rating) return;
      rating = choice;
      matching.add(e.date);
    }
    if (rating && matching.size >= 3) return { rating, days: matching.size };
  };
}

const MAX_OBSERVATIONS = 4096;
const MAX_HISTORY_KEYS = MAX_OBSERVATIONS * 16;
const WINDOW_WHERE = `camera_id=? AND start_ms>=? AND start_ms<=? AND (start_ms,rowid)<(?,?)
  AND state='ended' AND end_ms>start_ms AND end_ms<=?`;
const INDEXED = 'FROM events INDEXED BY events_camera_time';
const KEY_ORDER = 'ORDER BY start_ms DESC,rowid DESC';

type HistorySample = { keys: number[]; population: number } | 'incomplete' | undefined;

// Only busy cameras need sampling. Look ahead using the covering index before loading any event JSON.
async function historySample(db: DatabaseSync, id: string, from: number, to: number, deadline: number): Promise<HistorySample> {
  if (Date.now() >= deadline) return 'incomplete';
  const more = db.prepare(`SELECT 1 ${INDEXED} WHERE camera_id=? AND start_ms>=? AND start_ms<? LIMIT 1 OFFSET ?`);
  if (!more.get(id, from, to, MAX_OBSERVATIONS)) return;

  const page = db.prepare(`SELECT rowid AS cursor,start_ms ${INDEXED} WHERE ${WINDOW_WHERE} ${KEY_ORDER} LIMIT ?`);
  const keys: number[] = [];
  let before = to;
  let cursor = 0;
  while (Date.now() < deadline) {
    const rows = page.all(id, from, before, before, cursor, to, PAGE * 4);
    for (const row of rows) {
      cursor = Number(row.cursor);
      before = Number(row.start_ms);
      keys.push(cursor);
    }
    if (keys.length > MAX_HISTORY_KEYS) return 'incomplete';
    if (rows.length === PAGE * 4) {
      await yieldToRecorder();
      continue;
    }
    if (keys.length <= MAX_OBSERVATIONS) return;

    // One deterministic pick per disjoint, equally populated stratum. Vary the offset
    // so alternating event types do not always land on the same side of each pair.
    const population = keys.length;
    const sample = Array.from({ length: MAX_OBSERVATIONS }, (_, i) => {
      const first = Math.floor((i * population) / MAX_OBSERVATIONS);
      const end = Math.floor(((i + 1) * population) / MAX_OBSERVATIONS);
      const fraction = (0.5 + i * 0.618033988749895) % 1;
      return keys[first + Math.floor((end - first) * fraction)];
    });
    return { keys: sample, population };
  }
  return 'incomplete';
}

async function observations(
  db: DatabaseSync, camera: ReviewWindow['cameras'][number], from: number, to: number, timezone: string, deadline: number, baseline = false,
) {
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const events: Observation[] = [];
  const sample = baseline ? await historySample(db, camera.id, from, to, deadline) : undefined;
  let skipped = 0;
  const result = (capped: boolean) => ({
    events,
    skipped,
    capped,
    sampled: !!sample && sample !== 'incomplete',
    population: sample && sample !== 'incomplete' ? sample.population : capped ? undefined : events.length + skipped,
  });
  if (sample === 'incomplete') return result(true);
  const fields = `SELECT rowid AS cursor,id,start_ms,end_ms,favorite,
      CASE WHEN length(CAST(data AS BLOB)) <= 2097152 AND json_valid(data)
      THEN json_extract(data,'$.types','$.level','$.thumbnailAt','$.segments[0].firstSeen',
        '$.segments[0].detections','$.segments[1].detections','$.segments[2].detections') END AS info`;
  const page = db.prepare(sample
    ? `${fields} FROM events WHERE rowid IN (SELECT value FROM json_each(?)) AND ${WINDOW_WHERE} ${KEY_ORDER}`
    : `${fields} ${INDEXED} WHERE ${WINDOW_WHERE} ${KEY_ORDER} LIMIT ?`);
  let before = to;
  let cursor = 0;
  for (let scanned = 0; scanned < MAX_OBSERVATIONS && Date.now() < deadline; scanned += PAGE) {
    const params = [camera.id, from, before, before, cursor, to];
    const rows = (sample
      ? page.iterate(JSON.stringify(sample.keys.slice(scanned, scanned + PAGE)), ...params)
      : page.iterate(...params, PAGE)) as unknown as Iterable<Row>;
    let slice = performance.now() + 12;
    let count = 0;
    for (const row of rows) {
      if (performance.now() >= slice) {
        if (Date.now() >= deadline) return result(true);
        await yieldToRecorder();
        slice = performance.now() + 12;
      }
      count++;
      cursor = row.cursor;
      before = row.start_ms;
      if (!row.info) {
        skipped++;
        continue;
      }
      const [types, level, thumbnail, first, ...groups] = JSON.parse(row.info);
      const objects = Array.isArray(types)
        ? types
            .filter((s): s is string => typeof s === 'string' && s !== 'motion')
            .slice(0, 8)
            .sort()
        : [];
      const start = row.start_ms;
      const end = row.end_ms;
      const [date, hour] = local.format(start).split(' ');
      const peak = [first, thumbnail].find((t) => Number.isFinite(t) && t > start + 1000 && t < end);
      events.push({
        id: row.id,
        cameraId: camera.id,
        camera: camera.name,
        start,
        end,
        anchor: peak ?? Math.min(start + 6000, (start + end) / 2),
        date,
        slot: Math.floor(Number(hour) / 3),
        type: objects.join('+').slice(0, 120) || 'motion',
        level: level === 'red' || level === 'yellow' ? level : 'green',
        favorite: row.favorite === 1,
        movement: movementOf(groups, start, end),
      });
    }
    if (count < PAGE) return result(!!sample);
    await yieldToRecorder();
  }
  if (Date.now() >= deadline) return result(true);
  if (sample) return result(false);
  const next = db.prepare(`SELECT 1 ${INDEXED} WHERE ${WINDOW_WHERE} LIMIT 1`);
  return result(!!next.get(camera.id, from, before, before, cursor, to));
}

function quantile(sorted: number[], p: number): number {
  return sorted[Math.floor((sorted.length - 1) * p)] ?? 0;
}

export async function reviewEvents(db: DatabaseSync, query: ReviewWindow, deadline = Date.now() + 25_000) {
  const profiles = [];
  const matches: Highlight[] = [];
  for (const camera of query.cameras) {
    const current = await observations(db, camera, query.from, query.to, query.timezone, deadline);
    const prior = await observations(db, camera, query.from - 14 * DAY, query.from, query.timezone, deadline, true);
    const history = prior.events;
    const days = new Set(history.map((e) => e.date)).size;
    const ready = days >= 3 && history.length >= 24 && !prior.capped && !prior.skipped;
    const slots = Array<number>(8).fill(0);
    const byType = new Map<string, number[]>();
    for (const ev of history) {
      slots[ev.slot]++;
      const durations = byType.get(ev.type) ?? [];
      durations.push(ev.end - ev.start);
      byType.set(ev.type, durations);
    }
    for (const durations of byType.values()) durations.sort((a, b) => a - b);
    const patterns = learnRoutes(ready ? history : []);
    const priority = priorityFor(ready ? history : [], ratings(db, camera.id));
    let adjusted = 0;
    const movementCounts = { unusualRoutes: 0, prolongedTracks: 0 };
    let routeOutliers = 0;
    let unusualCount = 0;
    let alerts = 0;
    for (const ev of current.events) {
      const reasons: string[] = [];
      const deviations = routeReasons(patterns, ev.movement, movementCounts);
      if (deviations.length) {
        reasons.push(...deviations);
        routeOutliers++;
      }
      const durations = byType.get(ev.type) ?? [];
      let score = deviations.length * 28;
      if (ready) {
        if (!durations.length || (history.length >= 100 && durations.length / history.length <= 0.01)) {
          reasons.push('Rare type (' + durations.length + '/' + history.length + ')');
          score += 30;
        }
        if (!slots[ev.slot] || (history.length >= 100 && slots[ev.slot] / history.length <= 0.01)) {
          reasons.push('Rare local 3-hour interval (' + slots[ev.slot] + '/' + history.length + ')');
          score += 20;
        }
        const median = quantile(durations, 0.5);
        if (durations.length >= 20 && ev.end - ev.start > Math.max(60_000, median * 2, quantile(durations, 0.95))) {
          reasons.push('Long for type (median ' + Math.round(median / 1000) + ' s, p95 ' + Math.round(quantile(durations, 0.95) / 1000) + ' s)');
          score += 25;
        }
      }
      const unusual = reasons.length > 0;
      if (unusual) unusualCount++;
      if (ev.level !== 'green') {
        alerts++;
        reasons.unshift('Camera rule: ' + ev.level);
        score += ev.level === 'red' ? 200 : 90;
      }
      if (query.unusualOnly && !unusual && ev.level === 'green') continue;
      const preference = priority(ev);
      if (preference) {
        adjusted++;
        score += (preference.rating === 'important' ? 1 : -1) * (preference.days ? 12 : 32);
        const source = preference.days ? 'similar feedback across ' + preference.days + ' prior days' : 'administrator rating';
        reasons.push(preference.rating + ' (' + source + ')');
      }
      if (ev.favorite) {
        reasons.push('Favorite');
        score += 10;
      }
      if (ev.type !== 'motion') score += 5;
      if (!reasons.length) reasons.push('Sample');
      const anchor = deviations.length && ev.movement ? ev.movement.at + Math.min(3000, ev.movement.elapsed / 2) : ev.anchor;
      matches.push({ ...ev, anchor, reasons, score, unusual });
    }
    profiles.push({
      camera: camera.name,
      baselineEvents: history.length,
      baselinePopulation: prior.population,
      baselineSampled: prior.sampled,
      baselineDays: days,
      ready,
      reviewed: current.events.length,
      unusualCount,
      routeOutliers,
      adjusted,
      ...movementCounts,
      learnedTracks: Object.fromEntries([...patterns].map(([label, profile]) => [label, profile.examples.length])),
      alerts,
      partial: current.capped || prior.capped || !!(current.skipped + prior.skipped),
    });
  }
  return { profiles, matches };
}

// Prefer distinct days and cameras at equal priority. Keep alerts even when close together.
export function groupKey(ev: Highlight): string {
  return JSON.stringify([ev.cameraId, ev.type, Math.floor(ev.start / 300000)]);
}

export function shortlist(matches: Highlight[], limit: number, withFallbacks = false): Highlight[] {
  const picked: Highlight[] = [];
  const days = new Map<string, number>();
  const cameras = new Map<string, number>();
  const ranked = [...matches].sort((a, b) => b.score - a.score || b.start - a.start || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  const fallbacks: Highlight[] = [];
  const candidates = ranked.filter((ev) => {
    const key = groupKey(ev);
    if (ev.level === 'green' && seen.has(key)) {
      if (withFallbacks && fallbacks.length < limit) fallbacks.push(ev);
      return false;
    }
    seen.add(key);
    return true;
  });
  while (picked.length < limit && candidates.length) {
    let best = 0;
    let high = -Infinity;
    for (const [i, ev] of candidates.entries()) {
      const priority = ev.score - Math.min(12, (days.get(ev.date) ?? 0) * 2 + (cameras.get(ev.cameraId) ?? 0) * 3);
      if (priority > high) {
        high = priority;
        best = i;
      }
    }
    const [ev] = candidates.splice(best, 1);
    picked.push(ev);
    days.set(ev.date, (days.get(ev.date) ?? 0) + 1);
    cameras.set(ev.cameraId, (cameras.get(ev.cameraId) ?? 0) + 1);
  }
  return picked.concat(fallbacks.slice(0, limit - picked.length));
}
