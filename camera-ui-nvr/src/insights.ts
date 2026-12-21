// Camera-local, rolling baseline. Never fit the reference distribution on the period being reported.
import { setImmediate as yieldToRecorder } from 'node:timers/promises';
import type { DatabaseSync } from 'node:sqlite';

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

async function observations(db: DatabaseSync, camera: ReviewWindow['cameras'][number], from: number, to: number, timezone: string, deadline: number) {
  const local = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const page = db.prepare(
    `SELECT rowid AS cursor,id,start_ms,end_ms,favorite,
      CASE WHEN length(CAST(data AS BLOB)) <= 2097152 AND json_valid(data)
      THEN json_extract(data,'$.types','$.level','$.thumbnailAt','$.segments[0].firstSeen') END AS info
      FROM events INDEXED BY events_camera_time WHERE camera_id=? AND start_ms>=? AND start_ms<=? AND (start_ms,rowid)<(?,?)
      AND state='ended' AND end_ms>start_ms AND end_ms<=? ORDER BY start_ms DESC,rowid DESC LIMIT ?`,
  );
  let before = to;
  let cursor = 0;
  let skipped = 0;
  const events: Observation[] = [];
  for (let scanned = 0; scanned < 4096 && Date.now() < deadline; scanned += PAGE) {
    const rows = page.iterate(camera.id, from, before, before, cursor, to, PAGE) as unknown as Iterable<Row>;
    let slice = performance.now() + 12;
    let count = 0;
    for (const row of rows) {
      if (performance.now() >= slice) {
        if (Date.now() >= deadline) return { events, skipped, capped: true };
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
      const [types, level, thumbnail, first] = JSON.parse(row.info);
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
      });
    }
    if (count < PAGE) return { events, skipped, capped: false };
    await yieldToRecorder();
  }
  return { events, skipped, capped: true };
}

function quantile(sorted: number[], p: number): number {
  return sorted[Math.floor((sorted.length - 1) * p)] ?? 0;
}

export async function reviewEvents(db: DatabaseSync, query: ReviewWindow, deadline = Date.now() + 25_000) {
  const profiles = [];
  const matches: Highlight[] = [];
  for (const camera of query.cameras) {
    const current = await observations(db, camera, query.from, query.to, query.timezone, deadline);
    const prior = await observations(db, camera, query.from - 14 * DAY, query.from, query.timezone, deadline);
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
    let unusualCount = 0;
    let alerts = 0;
    for (const ev of current.events) {
      const reasons: string[] = [];
      const durations = byType.get(ev.type) ?? [];
      let score = 0;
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
      if (ev.favorite) {
        reasons.push('Favorite');
        score += 10;
      }
      if (ev.type !== 'motion') score += 5;
      if (!reasons.length) reasons.push('Sample');
      matches.push({ ...ev, reasons, score, unusual });
    }
    profiles.push({
      camera: camera.name,
      baselineEvents: history.length,
      baselineDays: days,
      ready,
      reviewed: current.events.length,
      unusualCount,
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
