// Real, sequential excerpts only. Never bridge a gap in a recording, synthesize audio or expose a path to the model.
import { copyFile, mkdir, rm, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capture, FRAME_REACH_US, seekOf } from './frames.js';
import { groupKey, shortlist } from './insights.js';
import { keyframeAtOrBefore } from './reader.js';
import { stampFont } from './stamp.js';
import { combine } from './synopsis.js';
import type { Highlight } from './insights.js';
import type { SegmentRow } from './store.js';

export interface Recap {
  clips: { event: Highlight; at: number }[];
  skipped: number;
  timedOut: boolean;
  download?: { token: string; url: string; filename: string };
}

interface Source {
  ffmpegPath: string;
  dir: string;
  synopsis?: string;
  segment: (ev: Highlight) => SegmentRow | undefined;
  mask: (id: string) => string | undefined;
  available: (id: string) => boolean;
}

export async function makeRecap(source: Source, matches: Highlight[], seconds: number, timezone: string): Promise<Recap> {
  const { dir, ffmpegPath } = source;
  const deadline = Date.now() + 150_000;
  const stamp = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, dateStyle: 'short', timeStyle: 'medium' });
  const capacity = Math.max(2, Math.ceil(seconds / 8));
  const frames = Math.floor((seconds * 12) / capacity);
  const parts: { event: Highlight; at: number; file: string; mask?: string }[] = [];
  const scratch = join(dir, 'parts');
  await mkdir(scratch, { recursive: true });
  // the ffmpeg of VION finds no font by itself on Windows: every excerpt failed there without this one
  await copyFile(stampFont(), join(scratch, 'stamp.ttf'));
  const disk = await statfs(dir);
  if (disk.bavail * disk.bsize < 512 * 1024 * 1024) throw new Error('Insufficient export space');
  let skipped = 0;
  let timedOut = false;
  const ffmpeg = (args: string[], timeout: number) =>
    capture(ffmpegPath, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-abort_on', 'empty_output', ...args], undefined, timeout, undefined, scratch);
  for (const [index, event] of shortlist(matches, capacity * 3, true).entries()) {
    if (parts.length >= capacity) break;
    if (event.level === 'green' && parts.some((part) => groupKey(part.event) === groupKey(event))) continue;
    const remaining = deadline - Date.now();
    if (remaining < 1500) {
      timedOut = true;
      break;
    }
    if (!source.available(event.cameraId)) {
      skipped++;
      continue;
    }
    const segment = source.segment(event);
    if (segment?.camera_id !== event.cameraId || event.anchor * 1000 < segment.start_us || event.anchor * 1000 >= segment.end_us) {
      skipped++;
      continue;
    }
    const end = Math.min(event.end, segment.end_us / 1000);
    const seekAt = source.synopsis && event.movement ? event.movement.at - 500 : event.anchor - 2000;
    const at = Math.ceil(Math.max(event.start, segment.start_us / 1000, Math.min(seekAt, end - (frames * 1000) / 12)));
    const count = Math.min(frames, Math.floor(((end - at) * 12) / 1000));
    const keyframe = keyframeAtOrBefore(segment, at * 1000);
    if (count < 12 || !keyframe || at * 1000 - keyframe.tsUs > FRAME_REACH_US) {
      skipped++;
      continue;
    }
    const seek = seekOf(segment, keyframe);
    const offset = Math.max(0, (at * 1000 - segment.start_us) / 1e6 - seek);
    const file = 'part-' + index + '.mp4';
    const mask = source.mask(event.cameraId);
    const caption = stamp.format(at) + '   ' + event.camera.replace(/[\r\n\t\p{C}]/gu, ' ').slice(0, 42);
    // No camera names, paths or model strings in the filter language.
    await writeFile(join(scratch, 'stamp.txt'), caption);
    const filter = [
      mask,
      'fps=12',
      'scale=960:540:force_original_aspect_ratio=decrease:force_divisible_by=2',
      'pad=960:540:(ow-iw)/2:(oh-ih)/2',
      'setsar=1',
      'format=yuv420p',
      !source.synopsis &&
      'drawtext=fontfile=stamp.ttf:textfile=stamp.txt:expansion=none:fontsize=21:fontcolor=white:x=16:y=h-th-16:box=1:boxcolor=black@0.75:boxborderw=6',
    ]
      .filter(Boolean)
      .join(',');
    try {
      await ffmpeg(
        [
          '-threads',
          '2',
          '-filter_threads',
          '1',
          '-noaccurate_seek',
          '-ss',
          seek.toFixed(3),
          '-i',
          segment.path,
          '-ss',
          offset.toFixed(3),
          '-t',
          (count / 12).toFixed(6),
          '-frames:v',
          String(count),
          '-map',
          '0:v:0',
          '-an',
          '-sn',
          '-dn',
          '-map_metadata',
          '-1',
          '-vf',
          filter,
          '-c:v',
          'libx264',
          '-threads',
          '2',
          '-preset',
          'veryfast',
          '-crf',
          '25',
          '-maxrate',
          '2200k',
          '-bufsize',
          '4400k',
          '-bf',
          '0',
          file,
        ],
        Math.min(remaining, 18_000),
      );
      parts.push({ event, at, file, mask });
    } catch {
      skipped++;
      if (!parts.length && skipped >= 4) break;
    }
  }
  if (!parts.length) return { clips: [], skipped, timedOut };
  parts.sort((a, b) => a.at - b.at);
  const montage = source.synopsis ? await combine(parts, scratch, source.synopsis, stamp, ffmpeg, deadline) : undefined;
  const files = montage?.files ?? parts.map((p) => p.file);
  if (!files.length) return { clips: [], skipped, timedOut: Date.now() >= deadline - 3000 };
  await writeFile(join(scratch, 'list.txt'), files.map((name) => "file '" + name + "'").join('\n') + '\n');
  await ffmpeg(['-f', 'concat', '-safe', '1', '-i', 'list.txt', '-map', '0:v:0', '-an', '-c', 'copy', '-movflags', '+faststart', join(dir, 'recap.mp4')], 12_000);
  await rm(scratch, { recursive: true, force: true });
  if (parts.some((p) => !source.available(p.event.cameraId) || source.mask(p.event.cameraId) !== p.mask))
    throw new Error('Camera or privacy settings changed during export');
  return { clips: (montage?.shown ?? parts).map(({ event, at }) => ({ event, at })), skipped, timedOut };
}
