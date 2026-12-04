// The sound source: the threshold, the adaptive baseline and the sustain, on a fake pipeline that delivers
// controlled s16le windows on a fake clock — the numbers are door_session's (median baseline, ×6, floor 500,
// 0.3 s sustain). Run: npx tsx spec/sound.spec.ts
import assert from 'node:assert/strict';

import { SoundRingSource } from '../src/sound.js';
import type { SpawnedPipeline } from '../src/sound.js';
import { runTests, test } from './helpers.js';

/** A window of s16le 8 kHz whose RMS is exactly `amp` (alternating ±amp samples). */
function windowOf(amp: number): Buffer {
  const buf = Buffer.alloc(1600);
  const a = Math.round(amp);
  for (let i = 0; i < 800; i++) buf.writeInt16LE(i % 2 === 0 ? a : -a, i * 2);
  return buf;
}

function fakeSpawner(windows: { rms: number; ms: number }[], clock: { now: number }) {
  return (): SpawnedPipeline => {
    const stdout = (async function* (): AsyncGenerator<Buffer> {
      for (const w of windows) {
        clock.now += w.ms;
        yield windowOf(w.rms);
      }
    })();
    return { stdout, kill: () => undefined };
  };
}

async function run(windows: { rms: number; ms: number }[], opts: Partial<ConstructorParameters<typeof SoundRingSource>[0]> = {}): Promise<string[]> {
  const clock = { now: 0 };
  const rings: string[] = [];
  const source = new SoundRingSource(
    { stream: 'test', sustainMs: 300, spawn: fakeSpawner(windows, clock), thresholdFloor: 500, thresholdFactor: 6, baseDefault: 80, ...opts },
    (info) => rings.push(info ?? ''),
    () => clock.now,
  );
  await source.start();
  await new Promise((resolve) => setTimeout(resolve, 60));
  await source.stop();
  return rings;
}

const quiet = { rms: 100, ms: 100 };
const loud = { rms: 600, ms: 100 };

test('the quiet microphone says nothing', async () => {
  const rings = await run([quiet, quiet, quiet, quiet, quiet, quiet, quiet, quiet]);
  assert.deepEqual(rings, []);
});

test('a sound that stays loud for the sustain rings once, with the numbers of the moment', async () => {
  const rings = await run([quiet, quiet, quiet, quiet, quiet, loud, loud, loud, loud, quiet, quiet]);
  assert.equal(rings.length, 1, 'one ring for the sustained sound');
  assert.match(rings[0], /rms 600 \(usual 80\)/);
});

test('a short loud blip does not ring — the sustain is not reached', async () => {
  const rings = await run([quiet, quiet, quiet, loud, loud, quiet, quiet, quiet, quiet]);
  assert.deepEqual(rings, []);
});

test('the floor decides below the factor: a sound over 500 rings even under ×6 of a low baseline', async () => {
  const rings = await run([quiet, quiet, quiet, quiet, quiet,
    { rms: 520, ms: 100 }, { rms: 520, ms: 100 }, { rms: 520, ms: 100 }, { rms: 520, ms: 100 }]);
  assert.equal(rings.length, 1);
});

test('a sound under the floor and under ×6 stays quiet', async () => {
  const rings = await run([quiet, quiet, quiet, quiet, quiet,
    { rms: 480, ms: 100 }, { rms: 480, ms: 100 }, { rms: 480, ms: 100 }, { rms: 480, ms: 100 }]);
  assert.deepEqual(rings, []);
});

void runTests();
