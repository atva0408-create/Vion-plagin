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

// Run separate calendar days against the same SQLite file, including an actual close and reopen.
async function successiveDays() {
  const dir = mkdtempSync(join(tmpdir(), 'nvr-daily-days-'));
  const filename = join(dir, 'nvr.db');
  let db = new Store(filename);
  let recording = true;
  let events = true;
  let renders = 0;
  let issued = 0;
  const opened: string[] = [];
  const schedule = () => new DailyRecaps({
    root: dir,
    store: db,
    cameras: () => [{ id: 'cam', name: 'Door' }],
    mask: () => undefined,
    busy: () => false,
    warn: () => {},
    render: async (q, _seconds, path) => {
      renders++;
      const summary = { events: events ? 1 : 0, unusual: 0, alerts: 0, incomplete: false };
      if (!events) return { ...summary, selected: [] };
      opened.push(path);
      writeFileSync(path, recording ? 'movie' : '');
      return { ...summary, selected: [{ id: 'e', cameraId: 'cam', start: q.from, at: q.from, reasons: [] }] };
    },
    download: async () => {
      issued++;
      return { token: 'test', url: '/api/download/test' };
    },
  });
  const first = Date.parse('2026-03-27T06:00:00Z');
  const realNow = Date.now;
  let clock = first;
  Date.now = () => clock;
  let reports = schedule();
  const status = async () => (await reports.tool('daily_recap', {}, ctx)).content as {
    video?: boolean; lastIssue?: string; summary?: { date: string; events: number };
  };
  try {
    assert.equal((await reports.tool('set_daily_recap', { ...config, at: '09:00' }, ctx)).error, undefined);
    await reports.tick(clock - 1);
    assert.equal(renders, 0);
    await reports.tick(clock);
    assert.equal((await status()).summary?.date, '2026-03-26');
    assert.equal(issued, 1);
    reports.stop();
    db.close();
    db = new Store(filename);
    reports = schedule();
    await reports.tick(clock);
    assert.equal(renders, 1);
    assert.ok(existsSync(opened[0]));
    clock += 86400000;
    events = false;
    await reports.tick(clock);
    const quiet = await status();
    assert.equal(quiet.summary?.date, '2026-03-27');
    assert.equal(quiet.summary?.events, 0);
    assert.equal(quiet.video, false);
    assert.equal(issued, 1);
    assert.ok(!existsSync(opened[0]));
    clock += 86400000;
    events = true;
    recording = false;
    await reports.tick(clock);
    assert.ok((await status()).lastIssue);
    assert.ok(!existsSync(opened[1]));
    assert.equal(issued, 1);
    recording = true;
    await reports.tick(clock + 119999);
    assert.equal(renders, 3);
    clock += 120000;
    await reports.tick(clock);
    assert.equal(renders, 4);
    const recovered = await status();
    assert.equal(recovered.lastIssue, undefined);
    assert.equal(recovered.video, true);
    assert.equal(recovered.summary?.date, '2026-03-28');
    assert.equal(issued, 2);
    assert.ok(existsSync(opened[2]));
    clock += 86400000;
    await reports.tick(clock);
    assert.equal((await status()).summary?.date, '2026-03-29');
    assert.ok(!existsSync(opened[2]));
    assert.equal(renders, 5);
    console.log('daily-recap: four days, SQLite reopen, no events, empty video, retry, recovery and rotation OK');
  } finally {
    Date.now = realNow;
    reports.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
await successiveDays();
