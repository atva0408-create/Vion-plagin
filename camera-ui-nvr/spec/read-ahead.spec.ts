// The database is read into the memory of the system before the recorder needs it page by page (src/read-ahead.ts).
// After the machine of our recorder was restarted, the plugin stood still twice for about 100 s over a database of
// 555 MB on a hard disk, and no camera was recorded (2027-01-01).
// Run: npx tsx spec/read-ahead.spec.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { API_EVENT } from '@camera.ui/sdk';

import VionNvr from '../src/index.js';
import { readAhead } from '../src/read-ahead.js';
import { Store } from '../src/store.js';

const MB = 1024 * 1024;
const dir = mkdtempSync(join(tmpdir(), 'nvr-ahead-'));
const file = (name: string, bytes: number) => {
  const path = join(dir, name);
  writeFileSync(path, '');
  truncateSync(path, bytes);
  return path;
};

// ---- what is read: all of it, the end when the memory is short, nothing when there is nothing to gain
{
  const big = file('big.db', 80 * MB);
  assert.equal((await readAhead(big, 4096 * MB)?.done)?.bytes, 80 * MB, 'all of it');
  assert.equal((await readAhead(big, 100 * MB)?.done)?.bytes, 50 * MB, 'half the free memory at most');
  assert.equal(readAhead(big, 40 * MB), undefined, 'no memory for it');
  assert.equal(readAhead(file('small.db', 5 * MB), 4096 * MB), undefined, 'a small one is read by the way');
  assert.equal(readAhead(join(dir, 'none.db'), 4096 * MB), undefined, 'a new recorder has none yet');
}

// ---- it ends: stopped with the plugin, or given up on a disk too slow
{
  const big = file('slow.db', 600 * MB);
  const stopped = readAhead(big, 4096 * MB);
  stopped?.stop();
  assert.equal(await stopped?.done, undefined, 'stopped');
  assert.equal(await readAhead(big, 4096 * MB, 1)?.done, undefined, 'too slow');
}

// ---- the locks of SQLite on the file stay: another process still cannot write into an open transaction
{
  const path = join(dir, 'locked.db');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = DELETE; CREATE TABLE t (a BLOB); INSERT INTO t VALUES (zeroblob(41943040))');
  db.exec('BEGIN IMMEDIATE');
  assert.ok((await readAhead(path, 4096 * MB)?.done)?.bytes, 'read while it is in use');
  const other = spawnSync(
    process.execPath,
    ['-e', "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE');", path],
    { encoding: 'utf8' },
  );
  assert.notEqual(other.status, 0, 'the other process must be refused');
  assert.match(other.stderr, /locked/);
  db.exec('ROLLBACK');
  db.close();
}

// ---- the recorder: what goes through the archive by the clock waits for the reading, and the log says how long it took
{
  const home = join(dir, 'home');
  mkdirSync(join(home, 'recordings'), { recursive: true });
  const store = new Store(join(home, 'nvr.db'), join(home, 'recordings'));
  store.sql.exec('CREATE TABLE filler (a BLOB); INSERT INTO filler VALUES (zeroblob(60000000))');
  store.close();

  const lines: string[] = [];
  const say = (message: string) => void lines.push(message);
  const noop = () => undefined;
  const hostEvents = new Map<string, () => void>();
  const api = {
    storagePath: home,
    on: (event: string, handler: () => void) => void hostEvents.set(event, handler),
    once: noop,
    emit: noop,
    notificationManager: { publish: async () => undefined },
    coreManager: { assistantAccess: async () => ({ allowed: false }), getFFmpegPath: () => new Promise<string>(noop), getPluginsByInterface: async () => [] },
  };
  const storage = { values: {}, getValue: async () => undefined, setValue: async () => undefined };
  const logger = { log: say, warn: say, error: say, debug: noop, attention: noop, trace: noop };
  const nvr = new VionNvr(logger as never, api as never, storage as never);
  const inside = nvr as unknown as { ahead?: { done: Promise<unknown> }; semantic: { warming?: Promise<void> }; stop(): Promise<void> };

  const ahead = inside.ahead;
  assert.ok(ahead, 'the reading starts with the plugin');
  hostEvents.get(API_EVENT.FINISH_LAUNCHING)!();
  assert.equal(inside.semantic.warming, undefined, 'the archive is not gone through meanwhile');
  await ahead.done;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inside.ahead, undefined);
  assert.ok(inside.semantic.warming, 'and is once it is over');
  await inside.semantic.warming;
  assert.equal(lines.filter((line) => /^The database of the archive was read into memory: \d+ MB in \d+(\.\d+)? s$/.test(line)).length, 1, lines.join('\n'));
  await inside.stop();
}

console.log('read-ahead.spec: the database is read in one go by a process of its own, its locks stay, the work on the archive waits OK');
process.exit(0);
