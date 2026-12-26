// A restart left events without a description for good (the recorder of a customer, 2026-12-23 and 24): the one it cut
// was only closed at the next start, and those ended just before it waited for the model in memory alone. Now the next
// start describes both, once, and not one that goes on. The real plugin twice over one folder, with a fake model.
// Run: npx tsx spec/describe-after-restart.spec.ts
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import VionNvr from '../src/index.js';

import type { Store } from '../src/store.js';
import type { RecordedEvent } from '../src/types.js';

const MINUTE = 60_000;
const now = Date.now();
const noop = () => undefined;
const jpeg = new Uint8Array([0xff, 0xd8, 1, 2, 3]);

const event = (id: string, startTime: number, more: Record<string, unknown> = {}) =>
  ({
    id,
    cameraId: 'cam1',
    state: 'active',
    startTime,
    lastUpdate: startTime + 20_000,
    types: ['person'],
    triggers: [],
    segmentIndex: 0,
    segments: [{ firstSeen: startTime, lastSeen: startTime + 20_000, zones: [], detections: [{ label: 'person', score: 0.9, trackId: 1 }], attributes: [] }],
    ...more,
  }) as unknown as RecordedEvent;
const ended = (id: string, startTime: number) => event(id, startTime, { state: 'ended', endTime: startTime + 20_000 });

interface Inside {
  store: Store;
  stop(): Promise<void>;
  describeLeftOver(): void;
  closeStaleEvents(now: number): void;
  describePictures(event: RecordedEvent): Promise<unknown>;
}

/** One run of the plugin over `dir`. The model answers when `open` is called; until then what asks it waits. */
function run(dir: string, waits = false) {
  const asked: string[] = [];
  const published: string[] = [];
  let open: () => void = noop;
  const gate = waits ? new Promise<void>((resolve) => (open = resolve)) : Promise.resolve();
  const nvr = new VionNvr(
    { log: noop, warn: noop, error: console.error, debug: noop, attention: noop, trace: noop } as never,
    {
      storagePath: dir,
      on: noop,
      once: noop,
      emit: noop,
      notificationManager: { publish: async (n: { tag: string }) => void published.push(n.tag) },
      coreManager: {
        assistantAccess: async () => (await gate, { allowed: true, model: 'test', vision: true, language: 'ru' }),
        assistantAsk: async () => ({ ok: true, json: { title: 'Человек у двери', description: 'Человек стоит у двери.', tags: 'человек, дверь' } }),
        getFFmpegPath: () => new Promise<string>(noop),
        getPluginsByInterface: async () => [],
      },
    } as never,
    { values: { aiDescriptions: true, aiNotify: true, aiMaxPerHour: 0 }, getValue: async () => undefined, setValue: async () => undefined } as never,
  );
  const inside = nvr as unknown as Inside;
  // no recording here: a picture for every event, and who was asked for
  inside.describePictures = async (ev) => (asked.push(ev.id), { pictures: [{ data: jpeg }] });
  const described = () => ['cut', 'waiting', 'asked', 'goes-on', 'old', 'told', 'lost'].filter((id) => !!inside.store.event(id) && !!(JSON.parse(inside.store.event(id)!.data) as { ai?: unknown }).ai);
  const settle = async () => {
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  return { nvr, inside, asked, published, described, settle, open: () => open() };
}

const dir = mkdtempSync(join(tmpdir(), 'nvr-after-restart-'));

// --- before the restart: one event is asked about, one waits behind it, two are still going on
{
  const first = run(dir, true);
  await first.nvr.ingestDetectionEvent('cam1', 'end' as never, ended('asked', now - 3 * MINUTE) as never);
  await first.nvr.ingestDetectionEvent('cam1', 'end' as never, ended('waiting', now - 2 * MINUTE) as never);
  await first.nvr.ingestDetectionEvent('cam1', 'start' as never, event('cut', now - MINUTE) as never);
  await first.nvr.ingestDetectionEvent('cam1', 'start' as never, event('goes-on', now - MINUTE) as never);
  // cut two hours ago: described too, but nobody is told of it now
  await first.nvr.ingestDetectionEvent('cam1', 'start' as never, event('old', now - 120 * MINUTE) as never);
  await first.settle();
  await first.inside.stop();
  // the answer that comes after the stop is nobody's
  first.open();
}

// --- a start that ends at once, before it came to them: they are still there for the next one
{
  const second = run(dir);
  assert.equal(second.inside.store.event('cut')?.state, 'ended');
  assert.deepEqual(second.described(), []);
  await second.inside.stop();
}

// --- the start that describes them
{
  const third = run(dir);
  // the server went on all the while (only the plugin was restarted): its event is active again, its own end offers it
  await third.nvr.ingestDetectionEvent('cam1', 'update' as never, event('goes-on', now - MINUTE, { lastUpdate: now }) as never);
  third.inside.describeLeftOver();
  await third.settle();
  assert.deepEqual(third.described().sort(), ['asked', 'cut', 'old', 'waiting'], 'the cut ones and those that waited');
  assert.deepEqual([...third.asked].sort(), ['asked', 'cut', 'old', 'waiting'], 'each once');
  assert.deepEqual([...third.published].sort(), ['ai:asked', 'ai:cut', 'ai:waiting'], 'no notice of what is long over');
  third.inside.describeLeftOver();
  await third.settle();
  assert.equal(third.asked.length, 4, 'and not again');
  await third.nvr.ingestDetectionEvent('cam1', 'end' as never, event('goes-on', now - MINUTE, { state: 'ended', endTime: now }) as never);
  await third.settle();
  assert.ok(third.described().includes('goes-on'), 'described at its own end');
  // an event whose end the server lost is closed by the sweep, and described then
  await third.nvr.ingestDetectionEvent('cam1', 'start' as never, event('lost', now - 30 * MINUTE) as never);
  third.inside.closeStaleEvents(now);
  await third.settle();
  assert.ok(third.described().includes('lost'));
  await third.inside.stop();
}

// --- nothing is left for the start after
{
  const fourth = run(dir);
  fourth.inside.describeLeftOver();
  await fourth.settle();
  assert.deepEqual(fourth.asked, []);
  await fourth.inside.stop();
}

// --- what the restart brought back is tried once: an event the model never answers does not come with every start
{
  const again = mkdtempSync(join(tmpdir(), 'nvr-after-restart-'));
  const first = run(again);
  await first.nvr.ingestDetectionEvent('cam1', 'start' as never, event('cut', now - MINUTE) as never);
  await first.inside.stop();
  const second = run(again, true);
  second.inside.describeLeftOver();
  await second.settle();
  await second.inside.stop();
  const third = run(again);
  third.inside.describeLeftOver();
  await third.settle();
  assert.deepEqual(third.asked, []);
  await third.inside.stop();
}

console.log('describe-after-restart.spec: cut and waiting events are described by the next start, once — ok');
process.exit(0);
