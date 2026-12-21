// Optional indexed metadata workload. It does not simulate camera decoding or hardware inference.
// node --import tsx spec/recap-load.ts
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { reviewEvents } from '../src/insights.js';

const root = mkdtempSync(join(tmpdir(), 'nvr-review-load-'));
const store = new Store(join(root, 'archive.db'));
const sql = store.sql;
const end = Date.parse('2026-03-16T00:00:00Z');
const day = 86400000;
const cameras = Array.from({ length: 32 }, (_, i) => ({ id: 'c' + i, name: 'camera ' + i }));
const event = sql.prepare("INSERT INTO events (id,camera_id,start_ms,end_ms,state,data) VALUES(?,?,?,?,'ended',?)");
try {
  sql.exec('BEGIN');
  for (const cam of cameras) {
    for (let i = 0; i < 14 * 96; i++) {
      const start = end - 14 * day + i * 900000;
      const data = {
        types: ['motion', 'person'],
        segments: [
          {
            firstSeen: start,
            detections: [
              {
                label: 'person',
                score: 0.85,
                firstSeen: start,
                lastSeen: start + 5000,
                path: { enterX: 0.1, enterY: 0.2, exitX: i >= 7 * 96 && i % 107 === 0 ? 0.12 : 0.8, exitY: 0.7 },
              },
            ],
          },
        ],
      };
      event.run(cam.id + '-' + i, cam.id, start, start + 20000, JSON.stringify(data));
      store.addSegment({
        camera_id: cam.id,
        role: 'high',
        path: 'unused',
        start_us: start * 1000,
        end_us: (start + 20000) * 1000,
        bytes: 10000,
        codec: 'h264',
        codec_string: 'avc1.42001e',
        width: 320,
        height: 180,
        video_pid: 256,
        audio_pid: -1,
        keyframes: JSON.stringify([[0, start * 1000]]),
      });
    }
  }
  sql.exec('COMMIT');
  const begin = performance.now();
  let examined = 0;
  let heartbeat = begin;
  let worst = 0;
  let heartbeats = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - heartbeat);
    heartbeat = now;
    heartbeats++;
  }, 10);
  const reader = store.archiveReader();
  try {
    for (let i = 0; i < cameras.length; i += 3) {
      const selected = cameras.slice(i, i + 3);
      const review = await reviewEvents(reader, { cameras: selected, from: end - 7 * day, to: end, timezone: 'UTC', unusualOnly: true });
      for (const row of review.profiles) {
        assert.ok(row.ready && !row.partial && row.routeOutliers > 0);
        examined += row.reviewed;
      }
      for (const c of selected) assert.equal(store.archiveTimes(c.id, 'high', end - 7 * day, end).length, 672);
    }
  } finally {
    clearInterval(timer);
    reader.close();
  }
  assert.equal(examined, 32 * 7 * 96);
  console.log(
    JSON.stringify({
      cameras: cameras.length,
      reviewed: examined,
      baseline: examined,
      elapsedMs: Math.round(performance.now() - begin),
      heartbeats,
      worstHeartbeatMs: Math.round(worst),
      memoryMB: Math.round(process.memoryUsage().rss / 1048576),
    }),
  );
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
