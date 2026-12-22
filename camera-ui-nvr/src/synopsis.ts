// Temporal montage for fixed cameras. Combine non-overlapping regions from different events, never two cameras.
// Keep both time labels and a visible colour boundary on every frame. This output is for navigation only.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as yieldToRecorder } from 'node:timers/promises';
import type { Highlight } from './insights.js';

const WIDTH = 96,
  HEIGHT = 54,
  PIXELS = WIDTH * HEIGHT;
const LENGTH = 3;
const STEPS = 3;
const FRAMES = LENGTH * STEPS;

export interface Part {
  event: Highlight;
  at: number;
  file: string;
  mask?: string;
}
interface View {
  part: Part;
  offset: number;
  frame: Uint8Array;
  weight: number;
  x: Float64Array;
  y: Float64Array;
}
interface Pair {
  first: View;
  second: View;
  vertical: boolean;
  cut: number;
  score: number;
}
type Encode = (args: string[], timeout: number) => Promise<Buffer>;

export function samples(part: Part, raw: Uint8Array): View[] {
  const views: View[] = [];
  for (let offset = 0; (offset * STEPS + FRAMES) * PIXELS <= raw.length; offset++) {
    const start = offset * STEPS * PIXELS;
    const frame = new Uint8Array(PIXELS);
    const x = new Float64Array(WIDTH),
      y = new Float64Array(HEIGHT);
    let weight = 0;
    for (let i = 0; i < PIXELS; i++) {
      let lo = 255,
        hi = 0,
        sum = 0;
      for (let f = 0; f < FRAMES; f++) {
        const v = raw[start + i + f * PIXELS];
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
        sum += v;
      }
      frame[i] = Math.round(sum / FRAMES);
      const change = Math.max(0, hi - lo - 24);
      x[i % WIDTH] += change;
      y[Math.floor(i / WIDTH)] += change;
      weight += change;
    }
    if (weight < 2400 || weight > 95000) continue;
    for (const axis of [x, y]) for (let i = 1; i < axis.length; i++) axis[i] += axis[i - 1];
    views.push({ part, offset, frame, x, y, weight });
  }
  return views;
}

// Find a boundary outside both motion envelopes and where the backgrounds still align.
function bestSplit(a: View, b: View, vertical: boolean): Pair | undefined {
  const left = vertical ? a.x : a.y,
    right = vertical ? b.x : b.y;
  let best: Pair | undefined;
  const margin = vertical ? 3 : 2;
  for (let cut = Math.ceil(left.length * 0.22); cut <= left.length * 0.78; cut += 2) {
    const first = left[cut - margin] / a.weight;
    const second = 1 - right[cut + margin] / b.weight;
    if (first < 0.96 || second < 0.96) continue;
    const n = vertical ? HEIGHT : WIDTH;
    let delta = 0,
      large = 0;
    for (let i = 0; i < n; i++) {
      const index = vertical ? i * WIDTH + cut : cut * WIDTH + i;
      const diff = Math.abs(a.frame[index] - b.frame[index]);
      delta += diff;
      if (diff > 32) large++;
    }
    if (delta / n > 14 || large / n > 0.08) continue;
    const score = first + second - delta / n / 40 - Math.abs(0.5 - cut / left.length) / 2 + Math.min(a.weight, b.weight) / 90000;
    if (!best || score > best.score) best = { first: a, second: b, vertical, cut: cut * 10, score };
  }
  return best;
}

export function pairViews(views: View[]): Pair[] {
  const options: Pair[] = [];
  for (let i = 0; i < views.length; i++)
    for (let j = i + 1; j < views.length; j++) {
      const a = views[i],
        b = views[j];
      if (a.part.event.cameraId !== b.part.event.cameraId || a.part.event.id === b.part.event.id || a.part.mask !== b.part.mask) continue;
      if (Math.abs(a.part.at - b.part.at) < 60_000) continue;
      let similar = 0;
      for (let k = 0; k < PIXELS; k += 5) if (Math.abs(a.frame[k] - b.frame[k]) < 24) similar++;
      if (similar < (PIXELS / 5) * 0.73) continue;
      for (const vertical of [true, false]) {
        const split = bestSplit(a, b, vertical) ?? bestSplit(b, a, vertical);
        if (split) options.push(split);
      }
    }
  const picked: Pair[] = [];
  const used = new Set<string>();
  for (const p of options.sort((a, b) => b.score - a.score)) {
    const ids = [p.first.part.event.id, p.second.part.event.id];
    if (ids.some((id) => used.has(id))) continue;
    ids.forEach((id) => used.add(id));
    picked.push(p);
  }
  return picked.sort((a, b) => a.first.part.at - b.first.part.at);
}

export async function combine(parts: Part[], dir: string, language: string, stamp: Intl.DateTimeFormat, ffmpeg: Encode, deadline: number) {
  const views: View[] = [];
  for (const part of parts) {
    if (Date.now() > deadline - 3000) break;
    const raw = await ffmpeg(
      ['-threads', '1', '-filter_threads', '1', '-i', part.file, '-vf', 'fps=3,scale=96:54:flags=area,format=gray', '-frames:v', '24', '-an', '-f', 'rawvideo', 'pipe:1'],
      Math.min(5000, deadline - Date.now()),
    );
    views.push(...samples(part, raw));
    await yieldToRecorder();
  }
  const files: string[] = [];
  const shown: Part[] = [];
  const warning = language.startsWith('ru') ? 'РАЗНОЕ ВРЕМЯ' : language.startsWith('de') ? 'VERSCHIEDENE ZEITEN' : 'DIFFERENT TIMES';
  for (const { first, second, vertical, cut } of pairViews(views)) {
    if (Date.now() > deadline - 3000) break;
    const a = vertical ? cut + ':540:0:0' : '960:' + cut + ':0:0';
    const b = vertical ? 960 - cut + ':540:' + cut + ':0' : '960:' + (540 - cut) + ':0:' + cut;
    const title = warning + '   /   ' + first.part.event.camera.replace(/[\r\n\t\p{C}]/gu, ' ').slice(0, 30);
    const when = (v: View) => stamp.format(v.part.at + v.offset * 1000);
    for (const [id, label] of [title, 'A    ' + when(first), 'B    ' + when(second)].entries()) await writeFile(join(dir, 'label-' + id + '.txt'), label);
    const text = (n: number, color: string, x: number, y: number) =>
      'drawtext=fontfile=stamp.ttf:textfile=label-' + n + '.txt:expansion=none:fontsize=21:fontcolor=' + color + ':x=' + x + ':y=' + y;
    const colors = ['0x51D3F9', '0xFFC35F'];
    const segment = (n: number, v: View, crop: string, out: string) =>
      '[' +
      n +
      ':v]trim=start_frame=' +
      v.offset * 12 +
      ':end_frame=' +
      (v.offset + LENGTH) * 12 +
      ',setpts=PTS-STARTPTS,crop=' +
      crop +
      ',drawbox=0:0:iw:ih:' +
      colors[n] +
      ':3[' +
      out +
      '];';
    const filter =
      segment(0, first, a, 'a') +
      segment(1, second, b, 'b') +
      '[a][b]' +
      (vertical ? 'hstack' : 'vstack') +
      '=inputs=2:shortest=1,pad=960:620:0:80:0x101923,' +
      text(0, 'white', 18, 12) +
      ',' +
      text(1, colors[0], 18, 47) +
      ',' +
      text(2, colors[1], 498, 47) +
      '[out]';
    const file = 'paired-' + files.length + '.mp4';
    await ffmpeg(
      [
        '-filter_complex_threads',
        '1',
        '-threads',
        '1',
        '-i',
        first.part.file,
        '-threads',
        '1',
        '-i',
        second.part.file,
        '-filter_complex',
        filter,
        '-map',
        '[out]',
        '-an',
        '-c:v',
        'libx264',
        '-threads',
        '2',
        '-preset',
        'veryfast',
        '-crf',
        '22',
        '-bf',
        '0',
        file,
      ],
      Math.min(12000, deadline - Date.now()),
    );
    files.push(file);
    for (const v of [first, second]) shown.push({ ...v.part, at: v.part.at + v.offset * 1000 });
  }
  return { files, shown };
}
