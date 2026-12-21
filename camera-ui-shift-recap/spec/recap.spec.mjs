import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiftReview, shiftWindow, TOOL } from '../dist/review.js';
import ShiftRecap from '../dist/index.js';

const ctx = { userId: 'owner', role: 'master', language: 'ru', timezone: 'Europe/Moscow' };
const request = { camera: 'Door', date: '2026-12-20', start: '22:00', end: '06:00', mode: 'video_and_compare' };
const now = Date.parse('2026-12-21T09:00:00Z');
const current = { from: '2026-12-20T19:00:00.000Z', to: '2026-12-21T03:00:00.000Z' };
const prior = { from: '2026-12-19T19:00:00.000Z', to: '2026-12-20T03:00:00.000Z' };
const details = { profiles: [{ camera: 'Door', alerts: 1 }], coverage: [{ camera: 'Door', unrecordedSeconds: 30 }] };
const movie = { content: { ...current, ...details }, references: [{ kind: 'download', id: 'one' }] };
const run = (service, overrides = {}, context = ctx) => service.run(TOOL.name, { ...request, ...overrides }, context, 60, now);

test('one silent movie and only prior totals for an overnight shift', async () => {
  const calls = [];
  const both = { profiles: [...details.profiles, { camera: 'Lobby' }], coverage: [...details.coverage, { camera: 'Lobby' }] };
  const video = { ...movie, content: { ...current, ...both } };
  const review = new ShiftReview(async () => ({
    async callAssistantTool(name, input, context) {
      calls.push({ name, input, context });
      return calls.length === 1 ? video : { content: { ...prior, ...both, selected: ['private'] } };
    },
  }));
  const result = await run(review, { also: ['Lobby'], unusualOnly: true, seconds: 45, schedule: 'daily' });
  assert.deepEqual(calls, [
    { name: 'smart_recap', input: { camera: 'Door', also: ['Lobby'], ...current, seconds: 45, unusualOnly: true }, context: ctx },
    { name: 'unusual_events', input: { camera: 'Door', also: ['Lobby'], ...prior }, context: ctx },
  ]);
  assert.deepEqual(result.references, movie.references);
  assert.deepEqual(result.content.current, video.content);
  assert.deepEqual(result.content.comparison, { ...prior, ...both });
});

test('compare never exports, video never loads the preceding shift', async () => {
  const calls = [];
  const review = new ShiftReview(async () => ({ async callAssistantTool(name) { calls.push(name); return movie; } }));
  await run(review, { mode: 'compare' }, { ...ctx, role: 'admin' });
  assert.deepEqual(calls, ['unusual_events', 'unusual_events']);
  calls.length = 0;
  assert.equal(await run(review, { mode: 'video' }), movie);
  assert.deepEqual(calls, ['smart_recap']);
});

test('reject invalid, unauthorised and unfinished requests before contacting NVR', async () => {
  let count = 0;
  const review = new ShiftReview(async () => { count++; });
  for (const invalid of [{ start: '24:00' }, { start: '06:00' }, { camera: ' ' }, { end: '15:00' }, { date: '2026-02-29' },
    { mode: 'auto' }, { also: [' door '] }, { also: ['a', 'b', 'c'] }, { seconds: 121 }, { seconds: 2 },
    { unusualOnly: 'false' }, { __preview: true }]) assert.ok((await run(review, invalid)).error);
  for (const bad of [{ role: 'viewer' }, { userId: ' ' }, { timezone: 'Invalid' }]) assert.ok((await run(review, {}, { ...ctx, ...bad })).error);
  assert.ok((await review.run('other', request, ctx, 60, now)).error);
  assert.equal(count, 0);
});

test('calendar comparison follows DST and rejects ambiguous or skipped boundaries', () => {
  const zone = 'Europe/Berlin';
  for (const day of ['2026-03-29', '2026-10-25']) assert.throws(() => shiftWindow(day, '02:30', '06:00', zone), RangeError);
  const local = shiftWindow('2026-03-28', '22:00', '06:00', zone);
  const earlier = shiftWindow('2026-03-28', '22:00', '06:00', zone, true);
  assert.equal(Date.parse(local.to) - Date.parse(local.from), 7 * 3600000);
  assert.equal(Date.parse(earlier.to) - Date.parse(earlier.from), 8 * 3600000);
  assert.equal(shiftWindow('2026-12-31', '23:30', '00:30', 'America/New_York').to, '2027-01-01T05:30:00.000Z');
});

test('loss of comparison never removes the existing video', async () => {
  const review = new ShiftReview(async () => ({ async callAssistantTool(name) {
    if (name === 'smart_recap') return movie;
    throw new Error('RPC unavailable');
  } }));
  const result = await run(review);
  assert.deepEqual(result.references, movie.references);
  assert.deepEqual(result.content.comparison, { ...prior, unavailable: true });
});

test('serialises work, releases lock on recorder failure and handles missing NVR', async () => {
  let unlock;
  const gate = new Promise((resolve) => { unlock = resolve; });
  let n = 0;
  const review = new ShiftReview(async () => {
    await gate;
    if (++n === 1) throw new Error('RPC');
    if (n === 2) return undefined;
    return { async callAssistantTool() { return movie; } };
  });
  const first = run(review);
  assert.match((await run(review)).error, /already/);
  unlock();
  assert.ok((await first).error);
  assert.ok((await run(review)).error);
  assert.equal(await run(review, { mode: 'video' }), movie);
});

test('the installed service honours the owner setting even for longer requests', async () => {
  const calls = [];
  const api = { coreManager: { async connectToPlugin(id) {
    assert.equal(id, '@vionvision/camera-ui-nvr');
    return { async callAssistantTool(_, args) { calls.push(args.seconds); return movie; } };
  } } };
  const plugin = new ShiftRecap({}, api, { values: { duration: '30' } });
  assert.equal(plugin.assistantTools()[0].adminOnly, true);
  assert.equal(plugin.storageSchema[0].defaultValue, '60');
  for (const seconds of [undefined, 20, 120]) {
    const reply = await plugin.callAssistantTool('review_shift', { ...request, date: '2020-12-20', seconds, mode: 'video' }, ctx);
    assert.deepEqual(reply, movie);
  }
  assert.deepEqual(calls, [30, 20, 30]);
});

test('a clock change in the preceding shift never discards a valid shift or invents a baseline', async () => {
  for (const date of ['2026-03-30', '2026-10-26']) {
    for (const mode of ['video_and_compare', 'compare']) {
      const calls = [];
      const review = new ShiftReview(async () => ({ async callAssistantTool(name, input) {
        calls.push(name);
        return { ...movie, content: { ...details, from: input.from, to: input.to } };
      } }));
      const result = await run(review, { date, start: '02:30', end: '06:00', mode }, { ...ctx, timezone: 'Europe/Berlin' });
      assert.deepEqual(calls, [mode === 'compare' ? 'unusual_events' : 'smart_recap']);
      assert.deepEqual(result.content.comparison, { unavailable: true, reason: 'invalid_local_time' });
      assert.equal(result.content.current.from, shiftWindow(date, '02:30', '06:00', 'Europe/Berlin').from);
      if (mode === 'video_and_compare') assert.deepEqual(result.references, movie.references);
    }
  }
});

test('reject a repeated interval, missing coverage or camera mismatch without losing the current result', async () => {
  for (const bad of [current, { profiles: [{ camera: 'Other' }] }, { coverage: [] },
    { coverage: [{ camera: 'Hall' }] }, { profiles: [null] }, { coverage: [undefined] }]) {
    const review = new ShiftReview(async () => ({ async callAssistantTool(name) {
      return name === 'smart_recap' ? movie : { content: { ...prior, ...details, ...bad } };
    } }));
    const result = await run(review);
    assert.deepEqual(result.content.comparison, { ...prior, unavailable: true });
    assert.deepEqual(result.references, movie.references);
  }
});

test('only compare identical camera sets even if the recorder returns another order', async () => {
  const review = new ShiftReview(async () => ({ async callAssistantTool(name) {
    const isCurrent = name === 'smart_recap';
    const rows = (isCurrent ? ['Door', 'Lobby'] : ['Lobby', 'Door']).map(camera => ({ camera }));
    return { content: { ...(isCurrent ? current : prior), profiles: rows, coverage: rows.toReversed() } };
  } }));
  const r = await run(review, { also: ['Lobby'] });
  assert.equal(r.content.comparison.from, prior.from);
  assert.equal(r.content.comparison.profiles.length, 2);
});

test('a synchronous error on a prior query also preserves the video', async () => {
  const review = new ShiftReview(async () => ({ callAssistantTool(name) {
    if (name === 'smart_recap') return Promise.resolve(movie);
    throw new Error('plugin unloaded');
  } }));
  const r = await run(review);
  assert.deepEqual(r.references, movie.references);
  assert.equal(r.content.comparison.unavailable, true);
});

test('the model learns about the button, without receiving its URL or token, with or without comparison', async () => {
  const id = 'a54df05c-5cad-4628-b2d1-77e20d673baf';
  const ref = { kind: 'download', id, url: '/api/download/' + id, label: 'clip.mp4' };
  const attached = { content: { ...movie.content, video: { created: true, downloadHours: 3 } }, references: [ref] };
  const review = new ShiftReview(async () => ({ async callAssistantTool(name) {
    return name === 'smart_recap' ? attached : { content: { ...prior, ...details } };
  } }));
  for (const mode of ['video', 'video_and_compare']) {
    const result = await run(review, { mode });
    const data = mode === 'video' ? result.content : result.content.current;
    assert.equal(data.video.downloadAttached, true);
    assert.equal(data.video.downloadHours, 3);
    assert.match(data.video.delivery, /download button/i);
    assert.doesNotMatch(JSON.stringify(result.content), /a54df05c|api\/download|clip\.mp4/);
    assert.deepEqual(result.references, [ref]);
    if (mode === 'video_and_compare') assert.equal(result.content.comparison.from, prior.from);
  }
  assert.equal(attached.content.video.downloadAttached, undefined);
});

test('no attachment is claimed on missing, foreign, malformed or hidden references', async () => {
  const id = '82dab6df-5317-4511-b2b9-0cddc6700372';
  const ref = { kind: 'download', id, url: '/api/download/' + id };
  for (const refs of [[], [{ ...ref, kind: 'event' }], [{ ...ref, url: 'https://other.invalid/d' }],
    [{ ...ref, url: '/api/download/not-valid' }], Array(12).fill({ kind: 'event', id }).concat(ref)]) {
    const review = new ShiftReview(async () => ({ async callAssistantTool() {
      return { content: { ...movie.content, video: { created: true } }, references: refs };
    } }));
    const r = await run(review, { mode: 'video' });
    assert.equal(r.content.video.downloadAttached, false);
    assert.doesNotMatch(JSON.stringify(r.content), /other\.invalid|82dab6df/);
  }
});

test('empty shift stays empty without an export retry or a promised file', async () => {
  let count = 0;
  const review = new ShiftReview(async () => ({ async callAssistantTool() {
    count++;
    return { content: { ...movie.content, video: { created: false, skippedAttempts: 1 } }, references: [] };
  } }));
  const r = await run(review, { mode: 'video' });
  assert.equal(count, 1);
  assert.equal(r.content.video.downloadAttached, false);
  assert.equal(r.content.video.skippedAttempts, 1);
  assert.match(r.content.video.delivery, /no video/i);
});
