import { cameraAudio, FloatChunks, LISTEN_RATE } from '@vionvision/speech';

import { RingTone } from './ring-tone.js';

import type { ListenCamera } from '@vionvision/speech';

/** Opt-in for a selected camera only. Read its ordinary audio stream without taking the talk channel. */
export function monitorRing(
  camera: ListenCamera,
  ffmpeg: () => Promise<string>,
  ring: () => void,
  log: (message: string) => void,
  open = cameraAudio,
): () => void {
  let stopping = false;
  let child: ReturnType<typeof cameraAudio> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let failures = 0;
  let lastCall = -Infinity;
  const reconnect = () => {
    if (stopping || retry) return;
    if (!failures) log('RV-3430 ring monitor lost the audio stream, reconnecting');
    retry = setTimeout(() => {
      retry = undefined;
      void start();
    }, Math.min(30000, 2000 * 2 ** Math.min(failures++, 4)));
    retry.unref();
  };
  async function start() {
    try {
      const path = await ffmpeg();
      if (stopping) return;
      const process = open(path, camera);
      child = process;
      const detector = new RingTone(LISTEN_RATE);
      const chunks = new FloatChunks();
      let ready = false;
      watchdog = setTimeout(() => process.kill('SIGKILL'), 15000);
      watchdog.unref();
      process.stderr.resume();
      // Failed spawns emit error and then close. Only close schedules a retry.
      process.once('error', () => log('RV-3430 audio reader failed'));
      process.once('close', () => {
        clearTimeout(watchdog);
        child = undefined;
        reconnect();
      });
      process.stdout.on('data', (chunk: Buffer) => {
        if (stopping || child !== process) return;
        watchdog?.refresh();
        if (!ready) {
          log('RV-3430 ring monitor receiving audio');
          failures = 0;
          ready = true;
        }
        if (detector.push(chunks.take(chunk)) && Date.now() - lastCall > 12_000) {
          lastCall = Date.now();
          try {
            ring();
          } catch {
            log('RV-3430 could not start a visit');
          }
        }
      });
    } catch {
      reconnect();
    }
  }
  void start();
  return () => {
    stopping = true;
    clearTimeout(watchdog);
    clearTimeout(retry);
    child?.kill('SIGKILL');
  };
}
