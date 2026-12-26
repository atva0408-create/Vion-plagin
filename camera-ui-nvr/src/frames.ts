// Pictures read out of the recording by ffmpeg for gone.ts and place.ts: a whole frame at a time (JPEG, for the text
// finder and the pictures shown), the small gray patch of a region, of one picture or of every half second of a
// stretch (compared with how the region looked), and a look at one keyframe (the patch and the whole picture small).
// A file of the recording is MPEG-TS from its keyframe on; a time in it is its offset from the file's start, as the
// export cuts a clip (export.ts clipPlan).

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

import { PATCH } from './gone.js';
import { OVERVIEW_H, OVERVIEW_W } from './place.js';
import { keyframeAtOrBefore, readKeyframe } from './reader.js';
import { parseKeyframes } from './store.js';

import type { Place } from './gone.js';
import type { Keyframe, SegmentRow } from './store.js';

/** A whole frame is made at most this wide: the finder works on 768 px, a small thing needs some of them. */
const FRAME_MAX_WIDTH = 1280;

/**
 * The longest one ffmpeg here may take (a picture, a look, the patches of one file): a decode that hung held every
 * search of the recorder behind it (they go one at a time) for good.
 */
const FFMPEG_TIMEOUT_MS = 120_000;

/** Runs ffmpeg and gives what it wrote; `input` is written to it first. Killed past `timeoutMs`. */
export function capture(
  bin: string,
  args: string[],
  input?: Uint8Array,
  timeoutMs = FFMPEG_TIMEOUT_MS,
  started?: (child: ChildProcess) => void,
  cwd?: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { cwd, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    started?.(proc);
    const out: Buffer[] = [];
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`ffmpeg took longer than ${timeoutMs / 1000} s`));
    }, timeoutMs);
    proc.stdout?.on('data', (d: Buffer) => out.push(d));
    proc.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
    proc.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim().split('\n').pop() ?? ''}`));
    });
    if (input && proc.stdin) {
      // a picture the ffmpeg did not need to read whole (it stopped at its first frame) breaks the pipe: not a failure
      proc.stdin.on('error', () => undefined);
      proc.stdin.end(Buffer.from(input));
    }
  });
}

/** The crop of a region as ffmpeg's filter: shares of the picture, whole even pixels. */
function cropOf(region: Place): string {
  const share = (v: number) => Math.max(0, Math.min(1, v)).toFixed(4);
  return `crop=trunc(iw*${share(region.width)}/2)*2:trunc(ih*${share(region.height)}/2)*2:trunc(iw*${share(region.x)}):trunc(ih*${share(region.y)})`;
}

const PATCH_FILTER = (region: Place) => `${cropOf(region)},scale=${PATCH}:${PATCH}:flags=area,format=gray`;

/** The privacy zones of the camera (privacy.ts) first, before anything of the picture is cut or made smaller. */
const masked = (mask: string | undefined, filter: string) => (mask ? `${mask},${filter}` : filter);

/** The last half second of a file is not asked for: its last frames may be cut, ffmpeg then writes nothing. */
const FILE_END_US = 500_000;

/**
 * How far past the keyframe before it a time is decoded to. A camera that sends a keyframe a minute or less often
 * needs minutes decoded for one picture: farther, the keyframe after the time is its picture when it is as near, and
 * there is none otherwise (a picture of another minute was taken for the time asked: a hole of a stream that stopped
 * in a file of an older version showed the thing still there).
 */
export const FRAME_REACH_US = 30_000_000;

/**
 * Where ffmpeg decodes a time of a file from: the keyframe before it in the index of the recorder, and the time as
 * ffmpeg's `-ss` lands on that keyframe (KEYFRAME_PAST_S). Asked for the time itself, ffmpeg's seek on MPEG-TS lands on
 * the last packet before it, mostly not a keyframe, and the decoder drops all up to the next keyframe: a time was read
 * as the picture of the keyframe after it (1-2 s late on most cameras; minutes, or nothing past the last keyframe of
 * a file, on one that sends keyframes rarely).
 */
export function seekOf(segment: Pick<SegmentRow, 'start_us'>, keyframe: Keyframe): number {
  return Number(((keyframe.tsUs - segment.start_us) / 1e6 + KEYFRAME_PAST_S).toFixed(3));
}

/** The seconds from where `seek` lands to `atUs`, as ffmpeg's `-ss` after `-i` and `trim` count them (≤ 0: none). */
const skipTo = (segment: Pick<SegmentRow, 'start_us'>, seek: number, atUs: number) => Math.floor(((atUs - segment.start_us) / 1e6 - seek) * 1000) / 1000;

/**
 * The whole picture of a file of the recording at a time in it (µs), as JPEG; undefined when there is none. Decoded
 * from the keyframe before; farther from it than FRAME_REACH_US, the keyframe after the time within as much, or none.
 * `mask`: the camera's privacy zones as ffmpeg's filter (privacyFilter), black in the picture.
 */
export async function frameAt(
  ffmpegPath: string,
  segment: Pick<SegmentRow, 'path' | 'start_us' | 'end_us' | 'keyframes'>,
  atUs: number,
  mask?: string,
  review?: { width: number; timeoutMs: number },
  maxWidth = FRAME_MAX_WIDTH,
): Promise<Uint8Array | undefined> {
  // A review is labelled with its requested time. Moving the sample back by
  // half a second can show the wrong side of a hand-off at a file boundary.
  if (review && (atUs < segment.start_us || atUs >= segment.end_us)) return undefined;
  const target = review ? atUs : Math.max(segment.start_us, Math.min(atUs, segment.end_us - FILE_END_US));
  const before = keyframeAtOrBefore(segment, target);
  const far = before !== undefined && target - before.tsUs > FRAME_REACH_US;
  // A later keyframe could be on the other side of the action or outside the requested interval.
  if (review && far) return undefined;
  const after = far ? parseKeyframes(segment.keyframes).find((kf) => kf.tsUs > target) : undefined;
  const from = far ? (after && after.tsUs - target <= FRAME_REACH_US ? after : undefined) : before;
  if (!from) return undefined;
  const seek = seekOf(segment, from);
  const skip = far ? 0 : skipTo(segment, seek, target);
  const jpeg = await capture(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      ...(review ? ['-threads', '2', '-filter_threads', '1'] : []),
      '-noaccurate_seek',
      ...(far ? ['-skip_frame', 'nokey'] : []),
      '-ss',
      seek.toFixed(3),
      '-i',
      segment.path,
      ...(skip > 0 ? ['-ss', skip.toFixed(3)] : []),
      '-frames:v',
      '1',
      '-vf',
      masked(mask, `scale='min(${review?.width ?? maxWidth},iw)':-2`),
      '-f',
      'image2pipe',
      '-c:v',
      'mjpeg',
      '-q:v',
      '3',
      'pipe:1',
    ],
    undefined,
    review?.timeoutMs,
  ).catch((error: Error) => {
    // a time past the frames of the file (it ends early): no picture there, not a failure of the search
    if (/Nothing was written|no packets|Output file is empty/i.test(error.message)) return Buffer.alloc(0);
    throw error;
  });
  return jpeg.length ? new Uint8Array(jpeg) : undefined;
}

/** A region of a picture (JPEG) as a JPEG of its own, at most `maxWidth` wide. */
export async function cropOfPicture(ffmpegPath: string, picture: Uint8Array, region: Place, maxWidth = 640): Promise<Uint8Array | undefined> {
  const jpeg = await capture(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'image2pipe',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-vf',
      `${cropOf(region)},scale='min(${maxWidth},iw)':-2`,
      '-f',
      'image2pipe',
      '-c:v',
      'mjpeg',
      '-q:v',
      '3',
      'pipe:1',
    ],
    picture,
  );
  return jpeg.length ? new Uint8Array(jpeg) : undefined;
}

/**
 * A region of a picture (JPEG) brought to `side` pixels along its longer side, a small one made larger: a model reads
 * pictures in blocks of pixels, and a person of sixty pixels is two or three of them.
 */
export async function closeOfPicture(ffmpegPath: string, picture: Uint8Array, region: Place, side: number): Promise<Uint8Array | undefined> {
  const jpeg = await capture(
    ffmpegPath,
    [
      ...['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1'],
      ...['-vf', `${cropOf(region)},scale=${side}:${side}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos`],
      ...['-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '3', 'pipe:1'],
    ],
    picture,
  );
  return jpeg.length ? new Uint8Array(jpeg) : undefined;
}

/**
 * A picture (JPEG) made square with gray around it, `side` pixels at most: what the core gives a model of the search by
 * description, whose plugins cut the ends off a picture that is not square.
 */
export async function squareOf(ffmpegPath: string, picture: Uint8Array, side = 448): Promise<Uint8Array | undefined> {
  const fit = `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`;
  const jpeg = await capture(
    ffmpegPath,
    [
      ...['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1'],
      ...['-vf', `${fit},pad='max(iw,ih)':'max(iw,ih)':(ow-iw)/2:(oh-ih)/2:color=0x727272`],
      ...['-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '3', 'pipe:1'],
    ],
    picture,
  );
  return jpeg.length ? new Uint8Array(jpeg) : undefined;
}

/** A region of a picture (JPEG) as PATCH × PATCH RGB: the look of a thing inside its outline (thing.ts thingLook). */
export async function rgbPatchOfPicture(ffmpegPath: string, picture: Uint8Array, region: Place): Promise<Uint8Array | undefined> {
  const raw = await capture(
    ffmpegPath,
    [
      ...['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1'],
      ...['-vf', `${cropOf(region)},scale=${PATCH}:${PATCH}:flags=area,format=rgb24`, '-f', 'rawvideo', 'pipe:1'],
    ],
    picture,
  );
  return raw.length >= PATCH * PATCH * 3 ? new Uint8Array(raw.subarray(0, PATCH * PATCH * 3)) : undefined;
}

/** How coloured a picture (JPEG) is: the mean distance of its chroma from gray (NIGHT_COLOUR tells the night one). */
export async function colourOfPicture(ffmpegPath: string, picture: Uint8Array): Promise<number | undefined> {
  const raw = await capture(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'image2pipe',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
      '-vf',
      `scale=${OVERVIEW_W}:${OVERVIEW_H}:flags=area,format=yuv444p`,
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    picture,
  );
  const plane = OVERVIEW_W * OVERVIEW_H;
  if (raw.length < 3 * plane) return undefined;
  let chroma = 0;
  for (let i = 0; i < plane; i++) chroma += Math.abs(raw[plane + i] - 128) + Math.abs(raw[2 * plane + i] - 128);
  return chroma / plane;
}

/** The gray patch of a region of a picture (JPEG). */
export async function patchOfPicture(ffmpegPath: string, picture: Uint8Array, region: Place): Promise<Uint8Array | undefined> {
  const raw = await capture(
    ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-frames:v', '1', '-vf', PATCH_FILTER(region), '-f', 'rawvideo', 'pipe:1'],
    picture,
  );
  return raw.length >= PATCH * PATCH ? new Uint8Array(raw.subarray(0, PATCH * PATCH)) : undefined;
}

/**
 * Seeking a keyframe a little past its time: on MPEG-TS ffmpeg's fast seek lands on the last packet at or before the
 * time asked, and the time asked is rounded to the millisecond. Less than a frame: 20 ms passed the keyframe of a 50
 * or 60 fps camera (a frame of 20 or 16.7 ms), and `-skip_frame nokey` decoded the next keyframe (measured 2026-10-14:
 * 0-10 ms land on the keyframe at 10-60 fps with and without B-frames, 20 ms on the next one at 50 and 60 fps).
 */
const KEYFRAME_PAST_S = 0.002;

/**
 * A look at one keyframe of a file of the recording (place.ts): the gray patch of a region, the whole picture small
 * and how coloured it is. Only the keyframe is decoded (0.15-0.2 s on the bench against 0.2-0.45 s for an exact time,
 * measured 2026-10-14): one ffmpeg makes both pictures, stacked in one frame of planar YUV 4:4:4, whose chroma tells a
 * night picture (gray, chroma at 128) from a day one.
 */
export async function lookOf(
  ffmpegPath: string,
  segment: Pick<SegmentRow, 'path' | 'start_us' | 'end_us'>,
  keyframeUs: number,
  region: Place,
  mask?: string,
  packet?: { codec: SegmentRow['codec']; data: Uint8Array },
): Promise<{ patch: Uint8Array; overview: Uint8Array; colour: number } | undefined> {
  const width = Math.max(PATCH, OVERVIEW_W);
  const height = PATCH + OVERVIEW_H;
  const raw = await capture(ffmpegPath, [
    '-hide_banner',
    '-loglevel',
    'error',
    ...(packet
      ? ['-threads', '1', '-f', packet.codec === 'h265' ? 'hevc' : 'h264', '-i', 'pipe:0']
      : ['-noaccurate_seek', '-skip_frame', 'nokey', '-ss', ((keyframeUs - segment.start_us) / 1e6 + KEYFRAME_PAST_S).toFixed(3), '-i', segment.path]),
    '-frames:v',
    '1',
    '-filter_complex',
    [
      `[0:v]${masked(mask, 'split=2')}[a][b];[a]${cropOf(region)},scale=${PATCH}:${PATCH}:flags=area,format=yuv444p,pad=${width}:${PATCH}:0:0[p]`,
      `[b]scale=${OVERVIEW_W}:${OVERVIEW_H}:flags=area,format=yuv444p,pad=${width}:${OVERVIEW_H}:0:0[o]`,
      '[p][o]vstack=inputs=2[out]',
    ].join(';'),
    '-map',
    '[out]',
    '-f',
    'rawvideo',
    'pipe:1',
  ], packet?.data).catch((error: Error) => {
    // a keyframe past the frames of the file (it ends early): no look there, not a failure of the search
    if (/Nothing was written|no packets|Output file is empty/i.test(error.message)) return Buffer.alloc(0);
    throw error;
  });
  const plane = width * height;
  if (raw.length < 3 * plane) return undefined;
  const patch = new Uint8Array(PATCH * PATCH);
  for (let y = 0; y < PATCH; y++) patch.set(raw.subarray(y * width, y * width + PATCH), y * PATCH);
  const overview = new Uint8Array(OVERVIEW_W * OVERVIEW_H);
  let chroma = 0;
  for (let y = 0; y < OVERVIEW_H; y++) {
    const row = (PATCH + y) * width;
    overview.set(raw.subarray(row, row + OVERVIEW_W), y * OVERVIEW_W);
    for (let x = 0; x < OVERVIEW_W; x++) chroma += Math.abs(raw[plane + row + x] - 128) + Math.abs(raw[2 * plane + row + x] - 128);
  }
  return { patch, overview, colour: chroma / (OVERVIEW_W * OVERVIEW_H) };
}

/**
 * The gray patches of a region every `stepMs` from one time to another (µs), out of the files of the recording that
 * cover it (in time order), each with its time. Decoded from the keyframe before the start (seekOf); farther from it
 * than FRAME_REACH_US, from the next keyframe of the stretch, the patches before it left out.
 */
export async function patchesOf(
  ffmpegPath: string,
  segments: Pick<SegmentRow, 'path' | 'start_us' | 'end_us' | 'keyframes'>[],
  fromUs: number,
  toUs: number,
  region: Place,
  stepMs: number,
  mask?: string,
): Promise<{ atMs: number; pixels: Uint8Array }[]> {
  const out: { atMs: number; pixels: Uint8Array }[] = [];
  const size = PATCH * PATCH;
  for (const segment of segments) {
    const startUs = Math.max(fromUs, segment.start_us);
    const endUs = Math.min(toUs, segment.end_us);
    if (endUs <= startUs) continue;
    const before = keyframeAtOrBefore(segment, startUs);
    const from = before && startUs - before.tsUs <= FRAME_REACH_US ? before : parseKeyframes(segment.keyframes).find((kf) => kf.tsUs >= startUs && kf.tsUs < endUs);
    if (!from) continue;
    const firstUs = Math.max(startUs, from.tsUs);
    const seek = seekOf(segment, from);
    const skip = skipTo(segment, seek, firstUs);
    const raw = await capture(ffmpegPath, [
      '-hide_banner',
      '-loglevel',
      'error',
      '-noaccurate_seek',
      '-ss',
      seek.toFixed(3),
      // before `-i`: the reading stops at the end of the stretch, on the clock `-ss` set (trim's too). At least the
      // keyframe: a stretch ending within the 2 ms past it gave 0 (no end: the whole file) or less (ffmpeg failed)
      '-t',
      Math.max(0.001, (endUs - segment.start_us) / 1e6 - seek).toFixed(3),
      '-i',
      segment.path,
      '-vf',
      // the steps counted from the first frame of the stretch, as the times are given (from the keyframe's clock they
      // were up to a step late), each the last frame at or before its time (`round=up`; the nearest rounding gave the
      // last frame up to half a step after it)
      `${skip > 0 ? `trim=start=${skip.toFixed(3)},` : ''}setpts=PTS-STARTPTS,${masked(mask, `fps=${(1000 / stepMs).toFixed(3)}:round=up,${PATCH_FILTER(region)}`)}`,
      '-f',
      'rawvideo',
      'pipe:1',
    ]);
    for (let i = 0; (i + 1) * size <= raw.length; i++) {
      const atMs = Math.round(firstUs / 1000 + i * stepMs);
      if (out.length && atMs <= out[out.length - 1].atMs) continue;
      out.push({ atMs, pixels: new Uint8Array(raw.subarray(i * size, (i + 1) * size)) });
    }
  }
  return out;
}

/** Round what the box is about, this much of its longer side is cut out: an arm swung or a step aside stays inside. */
const SHEET_MARGIN = 1.35;
/** Cut no closer than this many pixels: a person of fifty pixels made larger shows blocks of the encoder, not a person. */
const SHEET_LEAST = 224;
/** A stretch shorter than this shows no action. */
export const SHEET_LEAST_US = 1_000_000;

/**
 * A stretch of a file of the recording as one picture: `side` × `side` frames taken evenly over it, left to right and
 * top to bottom, each the square of `frame` pixels around a box (actions.ts). One JPEG instead of a clip: nothing of
 * the stretch is encoded as video again, and the service needs no video decoder for what a camera wrote. The part of
 * the stretch the file has; undefined when that is too short, or farther from a keyframe than FRAME_REACH_US.
 */
export async function sheetOf(
  ffmpegPath: string,
  segment: Pick<SegmentRow, 'path' | 'start_us' | 'end_us' | 'keyframes' | 'width' | 'height'>,
  fromUs: number,
  toUs: number,
  box: Place,
  sheet: { side: number; frame: number },
  mask?: string,
): Promise<Uint8Array | undefined> {
  const { width, height } = segment;
  const startUs = Math.max(fromUs, segment.start_us);
  const endUs = Math.min(toUs, segment.end_us);
  const from = keyframeAtOrBefore(segment, startUs);
  if (!width || !height || endUs - startUs < SHEET_LEAST_US || !from || startUs - from.tsUs > FRAME_REACH_US) return undefined;
  const even = (v: number) => Math.floor(v / 2) * 2;
  const least = Math.min(width, height);
  const cut = even(Math.min(least, Math.max(SHEET_LEAST, box.width * width * SHEET_MARGIN, box.height * height * SHEET_MARGIN)));
  const at = (middle: number, all: number) => even(Math.max(0, Math.min(all - cut, middle * all - cut / 2)));
  const count = sheet.side * sheet.side;
  const seek = seekOf(segment, from);
  const skip = skipTo(segment, seek, Math.max(startUs, from.tsUs));
  const filter = [
    ...(skip > 0 ? [`trim=start=${skip.toFixed(3)}`] : []),
    'setpts=PTS-STARTPTS',
    ...(mask ? [mask] : []),
    `fps=${((count * 1e6) / (endUs - startUs)).toFixed(4)}:round=up`,
    `crop=${cut}:${cut}:${at(box.x + box.width / 2, width)}:${at(box.y + box.height / 2, height)}`,
    `scale=${sheet.frame}:${sheet.frame}:flags=area`,
    // a file that ends a frame early still gives a whole sheet: its last frame stands
    `tpad=stop=${count}:stop_mode=clone`,
    `trim=end_frame=${count}`,
    `tile=${sheet.side}x${sheet.side}`,
  ].join(',');
  const jpeg = await capture(ffmpegPath, [
    ...['-hide_banner', '-loglevel', 'error', '-threads', '2', '-filter_threads', '1', '-noaccurate_seek', '-ss', seek.toFixed(3)],
    ...['-t', Math.max(0.001, (endUs - segment.start_us) / 1e6 - seek).toFixed(3), '-i', segment.path, '-frames:v', '1', '-vf', filter],
    ...['-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '3', 'pipe:1'],
  ]).catch((error: Error) => {
    if (/Nothing was written|no packets|Output file is empty/i.test(error.message)) return Buffer.alloc(0);
    throw error;
  });
  return jpeg.length ? new Uint8Array(jpeg) : undefined;
}

// Read just the indexed access unit. A decoder seeking the complete file probes both ends
// on every sample, expensive on a cold disk. Older files may need their transport headers.
export async function indexedLook(ffmpeg: string, segment: SegmentRow, key: Keyframe, place: Place, mask?: string) {
  const frame = await readKeyframe(segment, key).catch(() => undefined);
  if (frame?.tsUs === key.tsUs) {
    const look = await lookOf(ffmpeg, segment, key.tsUs, place, mask, { codec: segment.codec, data: frame.data }).catch(() => undefined);
    if (look) return look;
  }
  return lookOf(ffmpeg, segment, key.tsUs, place, mask);
}
