import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { freemem } from 'node:os';

const MB = 1024 * 1024;
// read by the recorder itself in no time, whatever the disk
const SMALL_BYTES = 32 * MB;
// a disk slower than this is not waited for: the recorder goes on as it did without the reading
const LONGEST_MS = 3 * 60_000;

/** From `from` to the end, whatever is read is thrown away: only the memory of the system keeps it. */
const READER = `const fs = require('node:fs');
const [path, from] = process.argv.slice(1);
const file = fs.openSync(path, 'r');
const piece = Buffer.allocUnsafe(1 << 20);
let at = Number(from);
for (let got; (got = fs.readSync(file, piece, 0, piece.length, at)) > 0; ) at += got;`;

export interface AheadResult {
  bytes: number;
  ms: number;
}
export interface Ahead {
  /** What was read; undefined when it ended before (an error, stopped, too slow). Never rejects. */
  done: Promise<AheadResult | undefined>;
  stop(): void;
}

/**
 * Reads the database once from one end to the other, so that it lies in the memory of the system. After the machine
 * started, every page was fetched from the disk alone, on the recorder's thread and while the models were being loaded
 * from the same disk: on a hard disk with a database of 555 MB the recorder stood still twice for about 100 s, and no
 * camera was recorded (2027-01-01). One after the other the same pages took 18 s, with the disk as busy.
 *
 * A process of its own does it, not a thread: a file opened and closed in this process would take away the locks SQLite
 * holds on it (POSIX locks belong to the process, not to the descriptor).
 *
 * Of a database larger than half the free memory the end is read: the newest rows are there. Undefined when there is
 * nothing worth reading: a small file, none yet, no memory for it.
 */
export function readAhead(path: string, free = freemem(), longestMs = LONGEST_MS): Ahead | undefined {
  let size = 0;
  try {
    size = statSync(path).size;
  } catch {
    // a new recorder has no database yet
  }
  const bytes = Math.min(size, Math.floor(free / 2));
  if (size < SMALL_BYTES || bytes < SMALL_BYTES) return undefined;

  const began = performance.now();
  const reader = spawn(process.execPath, ['-e', READER, path, String(size - bytes)], {
    stdio: 'ignore',
    windowsHide: true,
    // the desktop app runs its plugins with Electron, which is Node only when told so
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const stop = () => void reader.kill('SIGKILL');
  const late = setTimeout(stop, longestMs);
  late.unref();
  const done = new Promise<AheadResult | undefined>((resolve) => {
    reader.once('error', () => resolve(undefined));
    reader.once('exit', (code) => resolve(code === 0 ? { bytes, ms: performance.now() - began } : undefined));
  }).finally(() => clearTimeout(late));
  return { done, stop };
}
