import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { LISTEN_RATE } from '@vionvision/speech';

import { monitorRing } from '../src/ring-monitor.js';

import type { cameraAudio } from '@vionvision/speech';

const source = { generateRTSPUrl: () => '' };
const camera = { name: 'station', sources: [source], streamSource: source };

class Reader extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  killed = false;
  kill() {
    this.killed = true;
    this.emit('close');
  }
}

test('a silent stream is replaced once, broken samples join, and release cancels pending retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const readers: Reader[] = [];
  let rings = 0;
  const stop = monitorRing(
    camera,
    async () => 'ffmpeg',
    () => rings++,
    () => undefined,
    () => {
      const reader = new Reader();
      readers.push(reader);
      return reader as unknown as ReturnType<typeof cameraAudio>;
    },
  );
  await Promise.resolve();
  t.mock.timers.tick(15_000);
  assert.equal(readers[0].killed, true);
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(readers.length, 2);

  const pulse = new Float32Array(LISTEN_RATE * 3);
  for (let i = 0; i < LISTEN_RATE / 2; i++) pulse[i] = Math.sin((i * 435 * 2 * Math.PI) / LISTEN_RATE) * 0.02;
  const bytes = Buffer.from(pulse.buffer);
  readers[0].stdout.write(bytes);
  readers[1].stdout.write(bytes.subarray(0, 157));
  readers[1].stdout.write(bytes.subarray(157));
  assert.equal(rings, 0);
  readers[1].stdout.write(bytes);
  readers[1].stdout.write(bytes);
  assert.equal(rings, 1);
  readers[1].emit('error', new Error('test'));
  readers[1].emit('close');
  stop();
  t.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(readers.length, 2);
});

test('releasing while the path is being read prevents starting a reader', async () => {
  const path = Promise.withResolvers<string>();
  let started = 0;
  const stop = monitorRing(
    camera,
    () => path.promise,
    () => undefined,
    () => undefined,
    () => {
      started++;
      throw new Error('unexpected reader');
    },
  );
  stop();
  path.resolve('ffmpeg');
  await Promise.resolve();
  assert.equal(started, 0);
});
