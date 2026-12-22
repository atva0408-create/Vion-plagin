// A mark in the live view is not necessarily a recorded frame. On event-only cameras
// compare earlier recorded views with the latest readable one. Never fill gaps.
import { awayMask, patchDiff, timeline } from './gone.js';
import type { PlaceAnswer, PlaceLook, PlaceQuery, PlaceSources } from './place.js';

const STEP = 36_000;
const LIMIT = 168;
const DETAIL = 36;
const BACKGROUND = 0.32;
const MATCH = 0.39;
const MAX_WAIT_MS = 90_000;

interface Sample {
  look: PlaceLook;
  background: Uint8Array;
}
interface View {
  sample: Sample;
  hits: number;
  established: boolean;
}

export async function previousAppearance(sources: PlaceSources, query: Omit<PlaceQuery, 'cameraId'>): Promise<PlaceAnswer> {
  const end = Math.min(query.toMs, query.atMs);
  const runs = sources
    .recorded(query.fromMs, end)
    .map((r) => ({ startMs: Math.max(query.fromMs, r.startMs), endMs: Math.min(end, r.endMs) }))
    .filter((r) => r.endMs > r.startMs);
  const empty = { changes: [], passes: [], looks: 0 };
  if (!runs.length) return { ...empty, state: 'no-recording' };
  const { at, total, offsetOf } = timeline(runs);
  const away = awayMask(query.place, 64, 36);
  const cache = new Map<number, Sample>();
  const deadline = Date.now() + MAX_WAIT_MS;
  let looks = 0;
  let cut = false;
  const sample = async (ms: number) => {
    if (Date.now() >= deadline || looks >= LIMIT + DETAIL) {
      cut = true;
      return;
    }
    // An offset on a join belongs to the end of the earlier clip.
    const when = Math.max(query.fromMs, Math.floor(ms) - 1);
    looks++;
    const look = await sources.look(when);
    if (!look || look.atMs < query.fromMs || look.atMs > end || look.atMs > when + 2) return;
    if (cache.has(look.atMs)) return cache.get(look.atMs);
    const item = { look, background: away ? Uint8Array.from(away, (i) => look.overview[i]) : look.overview };
    cache.set(look.atMs, item);
    return item;
  };
  const step = Math.max(STEP, Math.ceil(total / LIMIT));
  const series: Sample[] = [];
  const views: View[] = [];
  const viewOf = (s: Sample) => views.find((v) => patchDiff(s.background, v.sample.background) < BACKGROUND);
  const resembles = (s: Sample, ref: Sample) => patchDiff(s.look.patch, ref.look.patch) < MATCH;
  let newer: Sample | undefined, different: Sample | undefined, before: Sample | undefined;
  let lastOffset = total;
  const seen = new Set<number>();
  // A second lighting condition is usable only after the original view returned
  // with the same patch. A passing person or one camera turn is not a new reference.
  for (let n = 0; n <= LIMIT && !cut; n++) {
    lastOffset = Math.max(1, total - n * step);
    const s = await sample(at(lastOffset));
    if (s && !seen.has(s.look.atMs)) {
      seen.add(s.look.atMs);
      series.push(s);
      if (!newer) {
        newer = s;
        views.push({ sample: s, hits: 1, established: true });
      } else {
        const v = viewOf(s);
        if (!v) {
          if (views.length < 12) views.push({ sample: s, hits: 1, established: false });
        } else if (!v.established) {
          if (resembles(s, v.sample)) v.hits++;
        } else if (resembles(s, v.sample)) {
          if (v === views[0]) for (const alt of views) if (alt.hits >= 2) alt.established = true;
          newer = s;
          different = undefined;
        } else if (different && viewOf(different) === v && resembles(s, different) && different.look.atMs - s.look.atMs >= 4000) {
          before = different;
          break;
        } else {
          different = s;
        }
      }
    }
    if (lastOffset <= 1) break;
  }
  if (!newer) return { ...empty, state: 'unreadable', looks };
  const markedMs = series[0].look.atMs;
  const base = { state: 'ok' as const, markedMs, toMs: markedMs, stepMs: step, passes: [], sampled: true };
  if (!before || !away) return { ...base, fromMs: series.at(-1)!.look.atMs, firstSameMs: newer.look.atMs, changes: [], looks, cut: cut || lastOffset > 1 || !away };
  // Refine in recorded time. Different light, an occlusion or an unreadable
  // picture is never in itself evidence for the time a thing was placed.
  let stride = step;
  let busy: { fromMs: number; toMs: number } | undefined;
  // A coarse sweep can land on either side of a long wall-clock pause. Re-sample
  // only the remaining recorded interval, keeping both brackets on real frames.
  for (let pass = 0; pass < 3 && !cut; pass++) {
    const a = offsetOf(before.look.atMs),
      b = offsetOf(newer.look.atMs);
    const original: Sample = before;
    stride = Math.max(2000, Math.ceil((b - a) / 12));
    let transient: { fromMs: number; toMs: number } | undefined;
    for (let o = a + stride; o < b && !cut; o += stride) {
      const s = await sample(at(o));
      if (!s || s.look.atMs <= before.look.atMs || s.look.atMs >= newer.look.atMs) continue;
      const v = viewOf(s);
      if (v?.established && resembles(s, v.sample)) {
        newer = s;
        break;
      }
      if (v === viewOf(original) && resembles(s, original)) {
        before = s;
        transient = undefined;
      } else if (transient) transient.toMs = s.look.atMs;
      else transient = { fromMs: s.look.atMs, toMs: s.look.atMs };
    }
    busy = transient;
    if (stride === 2000 || (a === offsetOf(before.look.atMs) && b === offsetOf(newer.look.atMs))) break;
  }
  const beforeMs = before.look.atMs,
    afterMs = newer.look.atMs;
  const gap = !runs.some((r) => r.startMs <= beforeMs && r.endMs >= afterMs);
  const change = { kind: 'changed' as const, beforeMs, afterMs, exact: false, ...(gap ? { gap: true } : busy ? { busy } : {}) };
  return { ...base, fromMs: beforeMs, firstSameMs: afterMs, changes: [change], looks, cut, stepMs: Math.max(stride, afterMs - beforeMs) };
}
