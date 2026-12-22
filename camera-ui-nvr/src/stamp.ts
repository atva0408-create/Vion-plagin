// The time and the camera written on the picture of an exported clip: a file handed to the police or a neighbour says
// when and where it was taken wherever it is opened. The text goes as subtitles drawn on the video (libass): one line a
// second, each with the wall clock of the recording at that place of the clip, so a pause left out of the clip shows as
// a jump of the time. The font comes with the plugin: a server need not have any.
import { existsSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Stamp {
  camera: string;
  /** the zone the times are told in; the server's own without one */
  zone?: Intl.DateTimeFormat;
}

/** A stretch of recording inside the clip's input: where it starts there and the time it was recorded at. */
export interface StampRun {
  atSec: number;
  startUs: number;
  durationSec: number;
}

const FONT = 'vion-stamp.ttf';
/** A clock changes on a quarter of an hour in every zone: the offset holds that long. */
const OFFSET_MS = 15 * 60_000;
const NAME_MAX = 42;

/**
 * The bundled font: beside the built plugin, or one folder up from the sources. The published bundle is CommonJS, where
 * the bundler leaves nothing of `import.meta`: `__dirname` tells the folder there, as in the intercom plugin.
 */
export function stampFont(): string {
  const here = typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));
  const found = [join(here, 'assets', FONT), join(here, '..', 'assets', FONT)].find((path) => existsSync(path));
  if (!found) throw new Error('The font of the date on the video is missing: install the recorder (VION NVR) again');
  return found;
}

/** Puts the subtitles and the font into `dir`; the filter returned names them from there (ffmpeg runs in `dir`). */
export async function writeStamp(dir: string, stamp: Stamp, runs: StampRun[], size: { width: number; height: number }): Promise<string> {
  await mkdir(join(dir, 'font'), { recursive: true });
  await copyFile(stampFont(), join(dir, 'font', FONT));
  await writeFile(join(dir, 'stamp.ass'), stampScript(stamp, runs, size));
  return 'ass=stamp.ass:fontsdir=font';
}

export function stampScript(stamp: Stamp, runs: StampRun[], size: { width: number; height: number }): string {
  const width = size.width > 0 ? size.width : 1280;
  const height = size.height > 0 ? size.height : 720;
  // braces and backslashes are commands of the subtitles, a line break would end the line
  const camera = stamp.camera
    .replace(/[\p{C}\p{Z}]+/gu, ' ')
    .replaceAll('{', '(')
    .replaceAll('}', ')')
    .replaceAll('\\', '/')
    .trim()
    .slice(0, NAME_MAX);
  const longest = `2026-12-22 18:59:15   ${camera}`.length;
  // a thirtieth of the height reads on every size; a long name on a narrow picture goes smaller to stay in it
  const font = Math.max(8, Math.floor(Math.min(Math.max(14, height / 30), (width * 0.94) / (longest * 0.6))));
  const pad = Math.round(font / 4);
  const margin = Math.round(font * 0.6);
  const style = `VION Stamp,${font},&H00FFFFFF,&H00FFFFFF,&H40000000,&H40000000,0,0,0,0,100,100,0,0,3,${pad},0,1,${margin},${margin},${margin},1`;
  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ' +
    'ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: S,${style}`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  const clock = localClock(stamp.zone);
  for (const run of runs) {
    const startMs = run.startUs / 1000;
    const endMs = startMs + run.durationSec * 1000;
    const at = (ms: number) => assTime(run.atSec + (ms - startMs) / 1000);
    for (let second = Math.floor(startMs / 1000) * 1000; second < endMs; second += 1000) {
      const from = at(Math.max(second, startMs));
      const to = at(Math.min(second + 1000, endMs));
      if (from !== to) lines.push(`Dialogue: 0,${from},${to},S,,0,0,0,,${clock(second)}   ${camera}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** `2026-12-22 18:59:15` of a moment. A day of a clip is 86 400 of them: the zone is asked once a quarter of an hour. */
function localClock(zone?: Intl.DateTimeFormat): (ms: number) => string {
  let from = NaN;
  let offset = 0;
  return (ms) => {
    const quarter = Math.floor(ms / OFFSET_MS) * OFFSET_MS;
    if (quarter !== from) {
      from = quarter;
      offset = offsetAt(quarter, zone);
    }
    return new Date(ms + offset).toISOString().slice(0, 19).replace('T', ' ');
  };
}

function offsetAt(ms: number, zone?: Intl.DateTimeFormat): number {
  if (!zone) return -new Date(ms).getTimezoneOffset() * 60_000;
  const parts: Record<string, number> = {};
  for (const part of zone.formatToParts(ms)) parts[part.type] = Number(part.value);
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - ms;
}

function assTime(sec: number): string {
  const total = Math.max(0, Math.round(sec * 100));
  const two = (n: number) => String(n).padStart(2, '0');
  const seconds = Math.floor(total / 100);
  return `${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}.${two(total % 100)}`;
}
