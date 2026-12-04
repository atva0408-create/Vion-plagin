// The watcher's own semantics: the hold-off lets one ring through and swallows the rest until it passes,
// whatever the source. Run: npx tsx spec/ring.spec.ts
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { RingWatcher } from '../src/ring.js';
import type { RingEvent } from '../src/types.js';
import { runTests, test } from './helpers.js';

test('the hold-off lets one ring through and swallows the rest until it passes', async () => {
  let now = 1000;
  const rings: RingEvent[] = [];
  const watcher = new RingWatcher({
    listener: { ring: (event) => rings.push(event) },
    holdOffMs: 100,
    sound: false,
    gwell: false,
    hook: false,
    now: () => now,
  });
  watcher.ring('manual', 'first');
  watcher.ring('manual', 'second');
  watcher.ring('sound', 'third');
  assert.equal(rings.length, 1, 'one ring, whoever said it');
  assert.equal(rings[0].source, 'manual');
  assert.equal(rings[0].info, 'first');
  assert.equal(watcher.ringCount, 1);
  assert.equal(watcher.suppressionCount, 2);

  now += 100;
  watcher.ring('hook', 'fourth');
  assert.equal(rings.length, 2);
  assert.equal(rings[1].source, 'hook');
  assert.equal(watcher.ringCount, 2);
  assert.equal(watcher.suppressionCount, 2);

  watcher.trigger('fifth');
  assert.equal(rings.length, 2, 'still inside the hold-off');
  assert.equal(watcher.suppressionCount, 3);

  now += 100;
  watcher.trigger();
  assert.equal(rings.length, 3);
  assert.equal(rings[2].source, 'manual');
  assert.equal(watcher.ringCount, 3);

  await watcher.start();
  await watcher.stop();
  await watcher.start();
  await watcher.stop();
});

test('a source that fails to start does not keep the watcher down', async () => {
  const rings: RingEvent[] = [];
  const online: [boolean, string | undefined][] = [];
  const watcher = new RingWatcher({
    listener: {
      ring: (event) => rings.push(event),
      online: (ok, reason) => online.push([ok, reason]),
    },
    holdOffMs: 0,
    sound: { stream: 'nope', spawn: () => ({ stdout: Readable.from([]), kill: () => undefined }), thresholdFloor: 500 },
    gwell: { devId: 1, devPassword: 'pw', clientFactory: () => ({ start: async () => { throw new Error('offline'); }, stop: async () => undefined, alive: false }) },
    hook: false,
  });
  await watcher.start();
  assert.ok(online.some(([ok]) => !ok), 'the failed gwell start is reported');
  watcher.ring('sound', 'x');
  watcher.ring('sound', 'y');
  assert.equal(rings.length, 2, 'hold-off 0 lets every ring through');
  await watcher.stop();
});

void runTests();
