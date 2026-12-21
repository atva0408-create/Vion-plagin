// Compare anonymous entry/exit positions in the same camera. Never link a track id across events.
export interface Movement {
  label: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  at: number;
  elapsed: number;
}

interface Pattern {
  examples: Movement[];
  maxDistance: number;
  longMs: number;
}

const SAMPLE = 160;
const LABELS = new Set(['person', 'vehicle', 'car', 'bicycle', 'truck', 'motorcycle', 'animal']);
export function movementOf(groups: unknown[], start: number, end: number): Movement | undefined {
  let best: Movement | undefined;
  let quality = 0;
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const d of group.slice(0, 12)) {
      if (!d?.path || !LABELS.has(d.label) || !Number.isFinite(d.score) || d.score < 0.55 || d.moving === false) continue;
      const { enterX: fromX, enterY: fromY, exitX: toX, exitY: toY } = d.path;
      if (![fromX, fromY, toX, toY].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) continue;
      if (!Number.isFinite(d.firstSeen) || !Number.isFinite(d.lastSeen)) continue;
      const at = Math.max(start, d.firstSeen);
      const elapsed = Math.min(end, d.lastSeen) - at;
      const distance = Math.hypot(toX - fromX, toY - fromY);
      if (elapsed < 1200 || distance < 0.15 || distance * d.score <= quality) continue;
      best = { label: d.label, fromX, fromY, toX, toY, at, elapsed };
      quality = distance * d.score;
    }
  }
  return best;
}

function separation(a: Movement, b: Movement): number {
  return Math.sqrt(((a.fromX - b.fromX) ** 2 + (a.fromY - b.fromY) ** 2 + (a.toX - b.toX) ** 2 + (a.toY - b.toY) ** 2) / 2);
}

function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((values.length - 1) * fraction)];
}

export function learnRoutes(history: { date: string; movement?: Movement }[]) {
  const grouped = new Map<string, { date: string; m: Movement }[]>();
  for (const { date, movement: m } of history) {
    if (!m) continue;
    const entries = grouped.get(m.label) ?? [];
    entries.push({ date, m });
    grouped.set(m.label, entries);
  }
  const patterns = new Map<string, Pattern>();
  for (const [label, entries] of grouped) {
    if (entries.length < 32) continue;
    const n = Math.min(SAMPLE, entries.length);
    const sample = Array.from({ length: n }, (_, i) => entries[Math.floor((i * entries.length) / n)]);
    if (new Set(sample.map((p) => p.date)).size < 3) continue;
    // Calibrate on other days only, so a burst of repeated detections cannot validate itself.
    const distances = sample.map(({ m, date }) => {
      let nearest = Infinity;
      for (const b of sample) if (b.date !== date) nearest = Math.min(nearest, separation(m, b.m));
      return nearest;
    });
    const elapsed = sample.map((p) => p.m.elapsed);
    const maxDistance = Math.max(0.2, percentile(distances, 0.95) + 0.06);
    const longMs = Math.max(30_000, percentile(elapsed, 0.5) * 3, percentile(elapsed, 0.95) * 1.25);
    patterns.set(label, { examples: sample.map((p) => p.m), maxDistance, longMs });
  }
  return patterns;
}

export function routeReasons(patterns: Map<string, Pattern>, m?: Movement, counts?: { unusualRoutes: number; prolongedTracks: number }): string[] {
  if (!m) return [];
  const profile = patterns.get(m.label);
  if (!profile) return [];
  const { examples, maxDistance, longMs } = profile;
  const reasons = [];
  const distance = Math.min(...examples.map((p) => separation(p, m)));
  if (distance > maxDistance) {
    if (counts) counts.unusualRoutes++;
    reasons.push(
      'Unusual entry/exit for ' +
      m.label +
      ' compared with ' +
      examples.length +
      ' earlier tracks (distance ' +
      distance.toFixed(2) +
      ', limit ' +
      maxDistance.toFixed(2) +
      ')',
    );
  }
  if (m.elapsed > longMs) {
    if (counts) counts.prolongedTracks++;
    reasons.push('Long tracked movement of ' + m.label + ' (' + Math.round(m.elapsed / 1000) + ' s, learned limit ' + Math.round(longMs / 1000) + ' s)');
  }
  return reasons;
}
