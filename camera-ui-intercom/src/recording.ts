/**
 * A visit kept as one file (VisitRecording): the panel's sound written by ffmpeg from the ring to the end, then laid
 * into the panel camera's video of that time, which the recorder (NVR) cuts. The panel's microphone hears its own
 * speaker, so the sound holds the visitor, the agent and the owner who took the call by voice.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';

import type { SoundRecording } from './intercom.js';
import type { VisitRecording } from './types.js';

/** A visit's sound is written for this long at most: a panel left in a call must not fill the disk. */
export const SOUND_MAX_SECONDS = 15 * 60;
/** ffmpeg is given this long to close the file once asked to stop, then it is killed (ADTS keeps what it wrote). */
const STOP_WAIT_MS = 5_000;

type Spawn = typeof spawn;

/**
 * Starts writing the sound of an RTSP address into `file` as AAC in ADTS: a stream of frames that stays readable however
 * ffmpeg ends (an MP4 killed before its end is not). `startedAt` is when ffmpeg began; it hears the panel a fraction
 * of a second later, which is as near as the visit's file needs.
 */
export function startSound(ffmpeg: string, url: string, file: string, options: { spawnProcess?: Spawn; now?: () => number; maxSeconds?: number } = {}): SoundRecording {
  const spawnProcess = options.spawnProcess ?? spawn;
  const startedAt = (options.now ?? Date.now)();
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-rtsp_transport',
    'tcp',
    '-i',
    url,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'aac',
    '-b:a',
    '48k',
    '-t',
    String(options.maxSeconds ?? SOUND_MAX_SECONDS),
    '-f',
    'adts',
    '-y',
    file,
  ];
  const child = spawnProcess(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', (chunk: Buffer) => {
    errors = (errors + chunk.toString()).slice(-500);
  });
  const closed = new Promise<void>((resolve) => {
    child.on('close', () => resolve());
    child.on('error', (error) => {
      errors = (errors + error.message).slice(-500);
      resolve();
    });
  });
  child.stdin.on('error', () => undefined);
  return {
    startedAt,
    stop: async () => {
      // «q» asks ffmpeg to finish what it holds; one that does not listen is killed after a while
      if (child.exitCode === null) child.stdin.end('q');
      const timer = setTimeout(() => child.kill('SIGKILL'), STOP_WAIT_MS);
      await closed;
      clearTimeout(timer);
      const bytes = await stat(file).then(
        (s) => s.size,
        () => 0,
      );
      return { bytes, ...(bytes ? {} : { error: errors.trim() || 'nothing came' }) };
    },
  };
}

export interface ClipParts {
  ffmpeg: string;
  /** the recorder's clip of the visit's time; absent when it gave none (`videoError` says why) */
  video?: { path: string; durationMs: number };
  videoError?: string;
  /** the sound and how far into the clip it begins (ms; the clip starts at `fromMs`) */
  sound?: { file: string; offsetMs: number };
  /** how long the visit's file covers, for its length when there is no video to tell it */
  lengthMs: number;
  out: string;
  spawnProcess?: Spawn;
}

/**
 * The visit's file: the recorder's video with the visit's sound laid in where it began, both copied (no re-encoding),
 * the movie header first (faststart: a TV and Telegram start showing before the end has come). Without the video the
 * file is the sound alone; without the sound, the video as the recorder cut it.
 */
export async function makeClipFile(parts: ClipParts): Promise<Omit<VisitRecording, 'file'>> {
  const { video, sound } = parts;
  if (!video && !sound) return { video: false, audio: false, error: parts.videoError ?? 'no video and no sound of the visit' };
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (video) args.push('-i', video.path);
  if (sound) {
    // a sound that began before the clip starts later inside its own file; one that began after waits in the clip
    if (sound.offsetMs < 0) args.push('-ss', (-sound.offsetMs / 1000).toFixed(3));
    else if (video) args.push('-itsoffset', (sound.offsetMs / 1000).toFixed(3));
    args.push('-i', sound.file);
  }
  if (video) args.push('-map', '0:v:0');
  if (sound) args.push('-map', `${video ? 1 : 0}:a:0`);
  else if (video) args.push('-map', '0:a:0?');
  args.push('-c', 'copy');
  // the clip is as long as the visit's video; the sound that goes on past it (the recorder's margin) is cut there
  if (video) args.push('-t', (video.durationMs / 1000).toFixed(3));
  args.push('-movflags', '+faststart', parts.out);
  try {
    await run(parts.spawnProcess ?? spawn, parts.ffmpeg, args);
  } catch (error) {
    await rm(parts.out, { force: true }).catch(() => undefined);
    return { video: false, audio: false, error: [`the file of the visit: ${(error as Error).message}`, parts.videoError].filter(Boolean).join('; ') };
  }
  const bytes = await stat(parts.out).then(
    (s) => s.size,
    () => 0,
  );
  return {
    video: Boolean(video),
    audio: Boolean(sound),
    seconds: Math.round((video?.durationMs ?? parts.lengthMs) / 1000),
    bytes,
    ...(parts.videoError ? { error: parts.videoError } : {}),
  };
}

/**
 * The small file of a visit (DOOR.md 5a, variant «small»): for Telegram, whose bot sends at most 50 MB, and a TV. At most
 * 1280×720 (a smaller video stays as it is), the video at about 700 kbit/s, ~20 MB for 3 minutes. Written beside and
 * renamed when done: a file cut short (a restart) is never taken for the small one.
 */
export async function makeSmallFile(ffmpeg: string, input: string, out: string, spawnProcess: Spawn = spawn): Promise<void> {
  const part = `${out}.part`;
  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    input,
    '-map',
    '0:v:0?',
    '-map',
    '0:a:0?',
    '-vf',
    "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-b:v',
    '700k',
    '-maxrate',
    '800k',
    '-bufsize',
    '1600k',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '48k',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    part,
  ];
  try {
    await run(spawnProcess, ffmpeg, args);
    await rename(part, out);
  } catch (error) {
    await rm(part, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** The SHA-256 of a file, hex: the house checks the file it fetched against it. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function run(spawnProcess: Spawn, ffmpeg: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => {
      errors = (errors + chunk.toString()).slice(-500);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(errors.trim() || `ffmpeg exit ${code}`))));
  });
}
