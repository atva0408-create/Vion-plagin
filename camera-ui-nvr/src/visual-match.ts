// Find a distinctive patch again within one fixed camera view. No identities or descriptors leave this module.
import { setImmediate as yieldToRecorder } from 'node:timers/promises';
import { capture } from './frames.js';
import type { Place } from './gone.js';

export const W = 192,
  H = 108;
const GRID = 12;
const N = GRID * GRID;
interface Rectangle {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Candidate {
  area: Place;
  score: number;
  moved: boolean;
  /** False for infrared, low saturation and older monochrome inputs. */
  colourCompared?: boolean;
}

export function readOverview(bin: string, jpeg: Uint8Array) {
  return capture(
    bin,
    [
      '-loglevel',
      'error',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-f',
      'image2pipe',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-vf',
      'scale=' + W + ':' + H + ':flags=area,format=yuv444p',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    jpeg,
    4000,
  );
}
function offsets(w: number, h: number) {
  const indices = [];
  for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) indices.push(Math.floor(((y + 0.5) * h) / GRID) * W + Math.floor(((x + 0.5) * w) / GRID));
  return indices;
}

export async function locate(old: Uint8Array, view: Uint8Array, area: Place): Promise<Candidate | undefined> {
  const plane = W * H;
  if (![plane, 3 * plane].includes(old.length) || ![plane, 3 * plane].includes(view.length)) return;
  if (![area.x, area.y, area.width, area.height].every(Number.isFinite)) return;
  const x = Math.round(area.x * W),
    y = Math.round(area.y * H);
  const w = Math.min(W - x, Math.round(area.width * W)),
    h = Math.min(H - y, Math.round(area.height * H));
  if (w < GRID || h < GRID || x < 0 || y < 0 || w * h > W * H * 0.55) return;
  const source = offsets(w, h).map((i) => y * W + x + i);
  const values = source.map((i) => old[i]);
  // Reject a similarly patterned object of a different hue. Only run this on
  // strong luma matches. A dim or infrared picture has no reliable hue.
  const colourMatch = (start: number, indices: number[]): boolean | undefined => {
    if (old.length !== plane * 3 || view.length !== plane * 3) return;
    let compared = 0,
      aligned = 0;
    for (let i = 0; i < N; i++) {
      const a = source[i],
        b = start + indices[i];
      const u = old[plane + a] - 128,
        v = old[2 * plane + a] - 128;
      const s = view[plane + b] - 128,
        t = view[2 * plane + b] - 128;
      const m = u * u + v * v,
        n = s * s + t * t;
      if (m < 16 * 16 || n < 16 * 16) continue;
      compared++;
      if (u * s + v * t >= 0.7 * Math.sqrt(m * n)) aligned++;
    }
    if (compared >= N / 6) return aligned >= 0.65 * compared;
  };
  const avg = values.reduce((s, v) => s + v, 0) / N;
  const centered = values.map((v) => v - avg);
  const power = centered.reduce((s, v) => s + v * v, 0);
  if (power < N * 12 * 12) return; // blank walls and nearly uniform masks cannot be recognized
  const hits: (Rectangle & { score: number; colourCompared: boolean })[] = [];
  let until = performance.now() + 10;
  for (const scale of [1, 0.84, 1.16]) {
    const sw = Math.round(w * scale),
      sh = Math.round(h * scale);
    const indices = offsets(sw, sh);
    for (let top = 0; top <= H - sh; top++) {
      if (performance.now() > until) {
        await yieldToRecorder();
        until = performance.now() + 10;
      }
      for (let left = 0; left <= W - sw; left++) {
        const start = top * W + left;
        let sum = 0,
          square = 0,
          dot = 0;
        for (let i = 0; i < N; i++) {
          const pixel = view[start + indices[i]];
          sum += pixel;
          square += pixel * pixel;
          dot += pixel * centered[i];
        }
        const variance = square - (sum * sum) / N;
        if (variance < N * 10 * 10 || dot < 0 || Math.abs(avg - sum / N) > 55) continue;
        const score = dot / Math.sqrt(power * variance);
        if (score < 0.76) continue;
        const colour = colourMatch(start, indices);
        if (colour !== false) hits.push({ x: left, y: top, w: sw, h: sh, score, colourCompared: colour === true });
        if (hits.length > 1000) return;
      }
    }
  }
  hits.sort((a, b) => b.score - a.score);
  const best = hits[0];
  if (!best || best.score < 0.86) return;
  const far = (p: Rectangle) => Math.abs(p.x + p.w / 2 - best.x - best.w / 2) > w * 0.5 || Math.abs(p.y + p.h / 2 - best.y - best.h / 2) > h * 0.5;
  if (hits.some((p) => far(p) && best.score - p.score < 0.08)) return;
  // A camera move can carry every object with it. Require a consistent background outside both patches.
  const inside = (p: Rectangle, i: number, j: number) => i >= p.x && i < p.x + p.w && j >= p.y && j < p.y + p.h;
  let changed = 0,
    seen = 0;
  for (let j = 0; j < H; j += 3)
    for (let i = 0; i < W; i += 3) {
      if (inside({ x, y, w, h }, i, j) || inside(best, i, j)) continue;
      if (Math.abs(old[j * W + i] - view[j * W + i]) > 35) changed++;
      seen++;
    }
  if (seen < 150 || changed / seen > 0.38) return;
  return {
    area: { x: best.x / W, y: best.y / H, width: best.w / W, height: best.h / H },
    moved: far({ x, y, w, h }),
    colourCompared: best.colourCompared,
    score: Math.min(1, Math.round(best.score * 100) / 100),
  };
}
