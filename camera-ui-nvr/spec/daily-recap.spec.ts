import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DailyRecaps, previousDay } from '../src/daily-recap.js';
import { Store } from '../src/store.js';
import type { AssistantToolContext } from '@camera.ui/sdk';

const berlin = 'Europe/Berlin';
for (const [date, hours] of [
  ['2026-03-30', 23],
  ['2026-10-26', 25],
] as const) {
  const day = previousDay(Date.parse(date + 'T06:00:00Z'), berlin);
  assert.equal(day.to - day.from, hours * 3600000);
}
const root = mkdtempSync(join(tmpdir(), 'nvr-daily-'));
const store = new Store(join(root, 'nvr.db'));
const ctx: AssistantToolContext = { userId: 'owner', role: 'master', timezone: 'Europe/Moscow', language: 'ru' };
const config = { enabled: true, at: '00:00', seconds: 30, cameras: ['Door'], unusualOnly: true };
const day = previousDay(Date.now(), ctx.timezone);
const now = day.to;
let calls = 0;
let busy = true;
let failing = true;
let movie = '';
let mask: string | undefined;
let cancelled: undefined | (() => Promise<unknown>);
const make = () =>
  new DailyRecaps({
    store,
    root,
    cameras: () => [{ id: 'cam', name: 'Door' }],
    mask: () => mask,
    busy: () => busy,
    warn: () => {},
    render: async (query, seconds, path, current) => {
      calls++;
      if (failing) throw new Error('IO failure');
      assert.equal(seconds, 30);
      assert.ok(query.unusualOnly);
      if (cancelled) {
        await cancelled();
        assert.ok(!current());
      }
      movie = path;
      writeFileSync(path, 'fixture');
      return {
        selected: [{ id: 'one', cameraId: 'cam', at: query.from + 1000, start: query.from, reasons: ['sample'] }],
        events: 1,
        unusual: 1,
        alerts: 0,
        incomplete: false,
      };
    },
    download: async (path, label, ttlMs) => {
      assert.ok(path === movie && existsSync(path));
      assert.equal(label, 'vion-daily-' + day.date + '.mp4');
      assert.ok(ttlMs <= 10800000);
      return { token: 'aabb', url: '/api/download/aabb' };
    },
  });
let rec = make();
const configure = (values: Record<string, unknown>, context = ctx) => rec.tool('set_daily_recap', values, context);
const latest = () => rec.tool('daily_recap', {}, ctx);
try {
  assert.ok((await configure(config, { ...ctx, role: 'user' })).error);
  assert.ok((await rec.tool('daily_recap', {}, { ...ctx, role: 'user' })).error);
  for (const bad of [{ at: '24:00' }, { at: '2:01' }, { seconds: 0 }, { cameras: ['Do'] }, { cameras: ['Door', 'cam'] }, { enabled: 'true' }])
    assert.ok((await configure({ ...config, ...bad })).error);
  assert.ok((await configure(config, { ...ctx, timezone: 'Not/AZone' })).error);
  assert.ok((await configure({ ...config, __preview: true })).content);
  assert.deepEqual((await latest()).content, { enabled: false });
  assert.equal((await configure(config)).error, undefined);
  await rec.tick(now);
  assert.equal(calls, 0);
  busy = false;
  await rec.tick(now);
  assert.equal(calls, 1);
  failing = false;
  await rec.tick(now + 30000);
  assert.equal(calls, 1);
  // Keep the retry on the same calendar day, even for test runs at midnight.
  const due = day.to;
  await configure(config);
  await Promise.all([rec.tick(due), rec.tick(due)]);
  assert.equal(calls, 2);
  assert.equal((await latest()).references?.[0]?.kind, 'download');
  rec.stop();
  rec = make();
  await rec.tick(due);
  assert.equal(calls, 2);
  assert.ok(existsSync(movie));
  await rec.invalidate('elsewhere', day.from, day.to);
  assert.ok(existsSync(movie));
  await rec.invalidate('cam', day.from, day.to);
  assert.ok(!existsSync(movie));
  await rec.tick(due);
  assert.equal(calls, 2);
  await configure(config);
  await rec.tick(due);
  mask = 'new-zone';
  assert.equal((await latest()).references, undefined);
  await rec.tick(due);
  assert.equal((await latest()).references?.[0]?.kind, 'download');
  await configure({ enabled: false, __preview: true });
  assert.ok(existsSync(movie));
  await configure({ enabled: false });
  assert.ok(!existsSync(movie));
  await configure(config);
  cancelled = () => configure({ enabled: false });
  await rec.tick(due);
  assert.ok(!existsSync(movie));
  assert.deepEqual((await latest()).content, { enabled: false });
  console.log('daily-recap.spec: time zones, access, preview, concurrent runs, restart, invalidation and cancellation OK');
} finally {
  rec.stop();
  store.close();
  rmSync(root, { recursive: true, force: true });
}
