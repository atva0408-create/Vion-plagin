// The live test on a bare machine: the panel's microphone straight from its RTSP through ffmpeg — the spawner
// is injectable, so no go2rtc is needed here (on the bench the sound source uses go2rtc's talk stream).
//   npx tsx spec/live.ts calib [seconds]   — print the RMS scale per second
//   npx tsx spec/live.ts ring  [seconds]   — the watcher rings on the presses; press at the marks
//   npx tsx spec/live.ts hook  [seconds]   — the same, with the hook source up on :3459 as well
import { spawn } from 'node:child_process';

import { RingWatcher } from '../src/ring.js';
import type { SpawnedPipeline } from '../src/sound.js';

const PANEL_RTSP = 'rtsp://192.168.10.214:554/onvif1';

function ffmpegSpawn(): SpawnedPipeline {
  const child = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-rtsp_transport', 'udp',
    '-i', PANEL_RTSP,
    '-map', '0:a:0',
    '-ac', '1', '-ar', '8000',
    '-f', 's16le', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'inherit'] });
  return { stdout: child.stdout!, kill: () => { child.kill(); } };
}

const mode = process.argv[2] ?? 'calib';
const seconds = Number(process.argv[3] ?? (mode === 'calib' ? 30 : 90));

if (mode === 'levels') {
  // every window above the bar, with its value — the shape of what the presses and the voices actually are
  const child = ffmpegSpawn();
  let carry: Buffer = Buffer.alloc(0);
  const t0 = Date.now();
  void (async () => {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      carry = carry.length ? Buffer.concat([carry, Buffer.from(chunk)]) : Buffer.from(chunk);
      while (carry.length >= 1600) {
        const window = carry.subarray(0, 1600);
        carry = carry.subarray(1600);
        let acc = 0;
        for (let i = 0; i < 800; i++) {
          const v = window.readInt16LE(i * 2);
          acc += v * v;
        }
        const rms = Math.sqrt(acc / 800);
        if (rms > 90) console.log(`t=${((Date.now() - t0) / 1000).toFixed(1)}s rms=${rms.toFixed(0)}`);
      }
    }
  })();
  setTimeout(() => { child.kill(); process.exit(0); }, (seconds + 5) * 1000).unref();
} else if (mode === 'calib') {
  const child = ffmpegSpawn();
  let carry: Buffer = Buffer.alloc(0);
  const t0 = Date.now();
  let second = -1;
  let sum = 0;
  let count = 0;
  const reader = (async () => {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      carry = carry.length ? Buffer.concat([carry, Buffer.from(chunk)]) : Buffer.from(chunk);
      while (carry.length >= 1600) {
        const window = carry.subarray(0, 1600);
        carry = carry.subarray(1600);
        let acc = 0;
        for (let i = 0; i < 800; i++) {
          const v = window.readInt16LE(i * 2);
          acc += v * v;
        }
        sum += Math.sqrt(acc / 800);
        count++;
      }
      const now = Math.floor((Date.now() - t0) / 1000);
      while (second < now) {
        second++;
        console.log(`t=${second}s windows=${count} meanRMS=${count ? (sum / count).toFixed(0) : '-'}`);
      }
      if (Date.now() - t0 > seconds * 1000) break;
    }
  })();
  void reader;
  setTimeout(() => { child.kill(); process.exit(0); }, (seconds + 5) * 1000).unref();
} else {
  const withHook = mode === 'hook';
  const watcher = new RingWatcher({
    listener: {
      ring: (ev) => console.log('RING:', ev.source, ev.info ?? '', new Date(ev.at).toISOString()),
      online: (ok, reason) => console.log('ONLINE:', ok, reason ?? ''),
    },
    sound: { stream: 'direct', spawn: ffmpegSpawn, thresholdFloor: 88, thresholdFactor: 1.05, sustainMs: 300 },
    gwell: false,
    hook: withHook ? { port: 3459 } : false,
    holdOffMs: 15_000,
  });
  await watcher.start();
  console.log(`watcher up (${withHook ? 'hook on :3459 too' : 'hook off'}), ${seconds}s — PRESS at t=10, 30, 50, 70`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  console.log('rings:', watcher.ringCount, 'suppressed:', watcher.suppressionCount);
  await watcher.stop();
  console.log('live done');
}
