import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantToolContext } from '@camera.ui/sdk';
import VionNvr from '../src/index.js';
import { Store } from '../src/store.js';
import { reviewEvents } from '../src/insights.js';

const root = mkdtempSync(join(tmpdir(), 'nvr-review-'));
const store = new Store(join(root, 'nvr.db'), root);
const bin = process.env.FFMPEG ?? 'ffmpeg';
const ctx: AssistantToolContext = { userId: 'one', role: 'admin', language: 'ru', timezone: 'Europe/Moscow' };
const cameras = new Map(
  ['door', 'lift'].map((id) => [
    id,
    {
      device: {
        id,
        name: id,
        zones: {
          privacy: [
            {
              points: [
                [0, 0],
                [50, 0],
                [50, 100],
                [0, 100],
              ],
            },
          ],
        },
      },
      recorders: new Map(),
    },
  ]),
);
let download = '';
const plugin = Object.assign(Object.create(VionNvr.prototype), {
  ready: Promise.resolve(),
  cameras,
  store,
  ffmpegPath: bin,
  exporting: new Set(),
  logger: { warn: console.warn },
  api: {
    storagePath: root,
    downloadManager: {
      createDownload: async (req: { filePath: string; ttlMs: number; cleanup: string }) => {
        assert.equal(req.ttlMs, 10800000);
        assert.equal(req.cleanup, 'on-expiry');
        download = req.filePath;
        return { token: '1234-abcd', url: '/api/download/1234-abcd' };
      },
    },
  },
}) as VionNvr;
const call = (name: string, args: Record<string, unknown>, context = ctx) => plugin.callAssistantTool(name, args, context);
const sql = store.sql.prepare("INSERT INTO events (id,camera_id,start_ms,end_ms,state,data) VALUES(?,?,?,?,'ended',?)");
const add = (id: string, at: number, camera = 'door', type = 'person', length = 10000, level = 'green') =>
  sql.run(id, camera, at, at + length, JSON.stringify({ types: ['motion', type], level }));
const day = 86400000;
const from = Date.parse('2025-01-21T00:00:00+03:00');
const start = from + 36000000;
const args = { camera: 'door', from, to: from + day };
try {
  // More than one page with equal timestamps, events straddling a boundary and a separate, cold camera.
  for (let i = 0; i < 80; i++) add('prior' + i, start - (1 + (i % 4)) * day);
  add('crossing', from - 1000);
  add('routine', start);
  add('rare', start + 60000, 'door', 'vehicle');
  add('long', start + 120000, 'door', 'person', 135000);
  add('night', from + 120000);
  add('alert', start, 'lift', 'person', 10000, 'red');
  add('cold', start + 60000, 'lift', 'animal');
  add('after', from + day);
  const review = await reviewEvents(store.sql, {
    cameras: [
      { id: 'door', name: 'door' },
      { id: 'lift', name: 'lift' },
    ],
    timezone: ctx.timezone,
    from,
    to: from + day,
    unusualOnly: true,
  });
  assert.equal(review.profiles[0].baselineEvents, 80);
  assert.equal(review.profiles[0].reviewed, 4);
  assert.equal(review.profiles[0].unusualCount, 3);
  assert.equal(review.profiles[1].ready, false);
  assert.equal(review.profiles[1].unusualCount, 0);
  assert.deepEqual(review.matches.map((e) => e.id).sort(), ['alert', 'long', 'night', 'rare']);
  // Low-traffic, exactly-full and high-traffic histories must be distinguished. Repeated timestamps
  // span multiple pages; a review must not use events that are still open at its start.
  const baseline = (id: string, deadline?: number) => reviewEvents(store.sql, {
    cameras: [{ id, name: id }], from, to: from + day, timezone: 'Europe/Moscow', unusualOnly: true,
  }, deadline);
  store.sql.exec('BEGIN');
  for (let i = 0; i < 4096; i++) add('edge' + i, start - (1 + (i % 4)) * day, 'edge');
  for (let i = 0; i < 8192; i++) add('busy' + i, start - (1 + (i % 14)) * day, 'busy', i % 2 ? 'vehicle' : 'person');
  add('old', from - 15 * day, 'busy');
  add('straddles', from - 100, 'busy');
  add('not-unusual', start, 'busy', 'vehicle');
  add('unseen', start + 50000, 'busy', 'animal');
  store.sql.exec('COMMIT');
  const edge = (await baseline('edge')).profiles[0];
  assert.equal(edge.baselinePopulation, 4096);
  assert.equal(edge.baselineSampled, false);
  assert.ok(edge.ready && !edge.partial);
  const busy = await baseline('busy');
  assert.equal(busy.profiles[0].baselinePopulation, 8192);
  assert.equal(busy.profiles[0].baselineEvents, 4096);
  assert.equal(busy.profiles[0].baselineDays, 14);
  assert.ok(busy.profiles[0].baselineSampled && busy.profiles[0].ready && !busy.profiles[0].partial);
  assert.deepEqual(busy.matches.map((e) => e.id), ['unseen']);
  assert.deepEqual(await baseline('busy'), busy);
  const expired = (await baseline('busy', Date.now() - 1)).profiles[0];
  assert.ok(expired.partial && !expired.ready);
  // Current observations are not sampled. A full window with one extra row must remain partial.
  store.sql.exec('BEGIN');
  for (let i = 0; i < 4097; i++) add('now' + i, start, 'traffic');
  store.sql.exec('COMMIT');
  const traffic = (await baseline('traffic')).profiles[0];
  assert.equal(traffic.reviewed, 4096);
  assert.ok(traffic.partial && !traffic.ready);
  // A deliberately oversized history must not be presented as a reliable sample.
  store.sql.prepare(
    `WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<65537)
     INSERT INTO events (id,camera_id,start_ms,end_ms,state,data)
     SELECT 'overflow-'||i,'overflow',?-(i%10)*86400000,?-(i%10)*86400000+1000,'ended','{}' FROM ids`,
  ).run(start-day, start-day);
  const overflow = (await baseline('overflow')).profiles[0];
  assert.ok(overflow.partial && !overflow.ready && !overflow.baselineSampled);
  assert.equal(overflow.baselinePopulation, undefined);
  for (const name of ['smart_recap', 'unusual_events', 'remember_object', 'forget_object', 'object_memory']) {
    assert.match((await call(name, args, { ...ctx, role: 'user' })).error ?? '', /administrator/i);
  }
  for (const invalid of [{ days: 8 }, { camera: 'do' }, { seconds: 121 }, { also: ['unknown'] }, { to: from + 8 * day }, { unusualOnly: 'yes' }]) {
    assert.ok((await call('smart_recap', { ...args, ...invalid })).error);
  }
  const empty = await call('smart_recap', args);
  assert.equal((await call('unusual_events', { ...args, days: 1 })).error, undefined);
  assert.ok((await call('unusual_events', { ...args, days: 2 })).error);
  assert.equal(empty.references?.length, 0);
  assert.equal(download, '');
  const obj = { camera: 'door', object: 'Box', time: start + 1000, area: { x: 0.6, y: 0.1, width: 0.3, height: 0.4 } };
  assert.ok((await call('remember_object', obj)).error);
  assert.ok((await call('remember_object', { ...obj, area: { ...obj.area, width: 1 } })).error);
  const file = join(root, 'part.ts');
  execFileSync(bin, [
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=white:size=320x180:rate=12',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=450',
    '-t',
    '10',
    '-c:v',
    'libx264',
    '-g',
    '12',
    '-c:a',
    'aac',
    '-f',
    'mpegts',
    file,
  ]);
  for (const at of [start, start + 60000]) {
    store.addSegment({
      camera_id: 'door',
      role: 'high',
      path: file,
      start_us: at * 1000,
      end_us: (at + 10000) * 1000,
      bytes: statSync(file).size,
      codec: 'h264',
      codec_string: 'avc1.42001e',
      width: 320,
      height: 180,
      video_pid: 256,
      audio_pid: 257,
      keyframes: JSON.stringify([[0, at * 1000]]),
    });
  }
  const report = await call('unusual_events', { ...args, also: ['lift'] });
  assert.equal(report.references?.length, 4);
  assert.equal(download, '');
  const reel = await call('smart_recap', { ...args, seconds: 15 });
  assert.equal(reel.references?.[0]?.kind, 'download', JSON.stringify(reel.content));
  assert.deepEqual(
    reel.references?.slice(1).map((r) => r.id),
    ['routine', 'rare'],
  );
  assert.ok(!JSON.stringify(reel).includes(root));
  const probe = JSON.parse(
    execFileSync(process.env.FFPROBE ?? 'ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', download], { encoding: 'utf8' }),
  );
  assert.equal(probe.streams.length, 1);
  assert.equal(probe.streams[0].codec_name, 'h264');
  assert.ok(+probe.format.duration <= 15.001 && +probe.format.duration >= 14);
  const pixels = execFileSync(bin, ['-loglevel', 'error', '-i', download, '-frames:v', '1', '-vf', 'scale=96:54,format=gray', '-f', 'rawvideo', '-']);
  assert.ok(pixels[20 * 96 + 20] < 20 && pixels[20 * 96 + 75] > 230, 'Privacy mask survives export');
  const preview = await call('remember_object', { ...obj, __preview: true });
  assert.equal(preview.images?.length, 1);
  const lookup = async (user = ctx) => (await call('object_memory', { object: 'box' }, user)).content as { known: boolean; sourceFrameAvailable: boolean };
  assert.equal((await lookup()).known, false);
  assert.equal((await call('remember_object', obj)).error, undefined);
  assert.equal((await lookup()).sourceFrameAvailable, true);
  assert.equal((await lookup({ ...ctx, userId: 'two' })).known, false);
  assert.equal((await call('forget_object', { object: 'box', __preview: true })).error, undefined);
  rmSync(file);
  assert.equal((await lookup()).sourceFrameAvailable, false);
  assert.equal((await call('forget_object', { object: 'box' })).error, undefined);
  assert.equal((await lookup()).known, false);
  console.log('insights.spec: rolling baseline, cold start, permissions, silent masked video and object memory OK');
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
