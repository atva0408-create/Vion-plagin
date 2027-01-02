import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Keep the same order and separate processes. Tests with an external camera or ffmpeg fixture run separately.
const tests = [
  'store',
  'pictures',
  'portions',
  'index-load',
  'start',
  'read-ahead',
  'late-model',
  'unindexed',
  'no-answer-types',
  'external',
  'recorder',
  'damaged-db',
  'describer',
  'describe-after-restart',
  'describe-pictures',
  'scene',
  'words',
  'paging',
  'stats',
  'storage',
  'camera-add',
  'trace-retention',
  'trace-cap',
  'retention',
  'retention-estimate',
  'keeping',
  'quality',
  'backup',
  'orphans',
  'filters',
  'levels',
  'assistant',
  'insights',
  'daily-recap',
  'routes',
  'watch',
  'incident',
  'synopsis',
  'attributes',
  'event-stats',
  'line-counts',
  'active',
  'assistant-actions',
  'ai',
  'people',
  'people-by-face',
  'vector-index',
  'vector-search',
  'person-route',
  'looks',
  'find-in-events',
  'actions',
  'gone',
  'privacy',
  'frames',
  'sparse-keyframes',
  'object-gone',
  'thing',
  'marked-thing',
  'place',
  'arrival',
  'place-history',
  'visits',
  'place-visits',
  'faces-nearest',
  'unknown-faces',
  'autoindex',
  'export',
  'export-codecs',
  'export-stamp',
  'timezone',
  'archive',
  'playback',
  'playback-gone',
  'transcode',
  'playback-h264',
  'record-copy',
  'h264-encoder',
  'ffmpeg-late',
  'episodes',
  'manual',
  'plan',
  'export-gate',
  'export-failures',
];

// SQLite and media fixtures otherwise accumulate in the system temp directory with every run.
for (const test of tests) {
  const dir = mkdtempSync(join(tmpdir(), 'nvr-spec-'));
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', `spec/${test}.spec.ts`], {
      env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir },
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      console.error(`Failed: ${test}.spec.ts`);
      process.exitCode = result.status ?? 1;
      break;
    }
  } finally {
    // Only the fresh directory returned by mkdtempSync for this child, after it has closed its files.
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
if (!process.exitCode) console.log(`Passed ${tests.length} NVR test suites`);
