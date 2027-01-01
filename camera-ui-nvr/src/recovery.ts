// A damaged nvr.db (a power cut, a failing disk) stopped the recording of every camera: the recorder did not start, or
// it ran and could not write a row, and nobody was told. The damaged file is put aside now, whole, the recording goes on
// in a new database at once, and what can still be read is copied over beside it.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { Store } from './store.js';

/** SQLite's codes for a database that is damaged, by their low byte: SQLITE_CORRUPT, SQLITE_NOTADB. */
const DAMAGED = new Set([11, 26]);
/** A page of the file that the disk does not give: SQLITE_IOERR_READ, _SHORT_READ, _CORRUPTFS. */
const UNREADABLE = new Set([266, 522, 8458]);

/** Whether the database said it is damaged; `unread` is a disk that did not give a page, which may pass. */
export function damageOf(error: unknown): 'damaged' | 'unread' | undefined {
  const code = (error as { errcode?: unknown } | undefined)?.errcode;
  if (typeof code !== 'number') return undefined;
  if (DAMAGED.has(code & 0xff)) return 'damaged';
  return UNREADABLE.has(code) ? 'unread' : undefined;
}

/**
 * Hears of every failed write of the recorder and says when the database has to be replaced: at once when it is
 * damaged, and when the disk did not give its pages five times in five minutes (one bad read is not a bad file).
 */
export class DamageWatch {
  private unread: number[] = [];

  public says(error: unknown, now = Date.now()): boolean {
    const kind = damageOf(error);
    if (kind !== 'unread') return kind === 'damaged';
    this.unread = [...this.unread.filter((at) => now - at < 300_000), now];
    return this.unread.length >= 5;
  }
}

const FOLDER = 'damaged-db';
const FILE = /^nvr-\d+\.db$/;
/** A database and what SQLite keeps beside it: the newest rows may be in the -wal alone. */
const PARTS = ['', '-wal', '-shm'];
/** The damaged files kept once their rows are copied: the newest ones. */
const KEPT = 2;

export const damagedFolder = (dataDir: string) => join(dataDir, FOLDER);

/** Moves nvr.db out of the way, whole. Nothing of it is deleted or written to. */
export function putAside(dataDir: string, reason: string, now = Date.now()): string {
  const folder = damagedFolder(dataDir);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, `nvr-${now}.db`);
  writeFileSync(`${file}.json`, JSON.stringify({ at: now, reason }));
  for (const part of PARTS) if (existsSync(join(dataDir, `nvr.db${part}`))) renameSync(join(dataDir, `nvr.db${part}`), file + part);
  return file;
}

interface Note {
  at?: number;
  reason?: string;
  /** when its rows had been copied */
  doneAt?: number;
  copied?: Record<string, number>;
  holes?: number;
}

function noteOf(file: string): Note {
  try {
    return JSON.parse(readFileSync(`${file}.json`, 'utf8')) as Note;
  } catch {
    return {};
  }
}

/** The damaged databases whose rows are not copied yet, the newest first: a restart goes on where it was. */
export function uncopied(dataDir: string): string[] {
  const folder = damagedFolder(dataDir);
  if (!existsSync(folder)) return [];
  const files = readdirSync(folder).filter((name) => FILE.test(name)).sort().reverse();
  return files.map((name) => join(folder, name)).filter((file) => !noteOf(file).doneAt);
}

export interface SalvageReport {
  file: string;
  reason?: string;
  /** rows copied, by table */
  copied: Record<string, number>;
  /** places of the file that could not be read */
  holes: number;
}

/** What is copied at once, small as it is: the known faces and what stays for a favourite. */
const FIRST = ['faces', 'face_images', 'kept_segments'];
/**
 * The rest, in this order: the favourites before the files they keep, or the retention deleted a file whose favourite
 * was not there yet. `long_segments` is made by the triggers of `segments`.
 */
const REST = [
  'events',
  'episodes',
  'episode_members',
  'segments',
  'pending_cleanup',
  'crossings',
  'event_trace',
  'unknown_faces',
  'face_sightings',
  'person_vectors',
  'clip_vectors',
  'action_looks',
];
/** Columns that hold JSON the recorder reads without asking: a row whose text was damaged is not taken. */
const JSON_COLUMN: Record<string, string> = { events: 'data', episodes: 'data', segments: 'keyframes', event_trace: 'data' };
/** Numbered by the new database, where rows of its own came first. */
const NUMBERED: Record<string, string> = { pending_cleanup: 'seq' };
/** Kept by its own key, without a row number. */
const BY_KEY: Record<string, string> = { action_looks: 'event_id' };

const BATCH_ROWS = 200;
/** The longest a batch holds the thread the video goes through, and the pause after it. */
const BATCH_MS = 30;
const PAUSE_MS = 15;
const LAST_ROW = Number.MAX_SAFE_INTEGER;

type Row = Record<string, string | number | bigint | Uint8Array | null>;

/** Copies what can be read of a damaged database into the one in use; a row that is there already stays as it is. */
export class Salvage {
  private readonly from: DatabaseSync;
  private readonly key: string;
  private readonly report: SalvageReport;
  /** the table being copied and the last row taken of it, kept in the new database with the rows themselves */
  private place: { table: string; after: number | string; copied: Record<string, number>; holes: number } | undefined;

  constructor(
    private readonly file: string,
    private readonly store: Store,
  ) {
    this.from = new DatabaseSync(file, { readOnly: true });
    this.key = `salvage.${/nvr-(\d+)\.db$/.exec(file)?.[1] ?? file}`;
    const kept = store.meta(this.key);
    if (kept) this.place = JSON.parse(kept) as NonNullable<Salvage['place']>;
    this.report = { file, reason: noteOf(file).reason, copied: this.place?.copied ?? {}, holes: this.place?.holes ?? 0 };
  }

  public close(): void {
    this.from.close();
  }

  /** What the recorder keeps about itself, which it reads as it opens the database. */
  public settings(): void {
    if (!this.place) this.whole('meta');
  }

  /** The small tables it needs from its first moment. */
  public first(): void {
    if (!this.place) FIRST.forEach((table) => this.whole(table));
  }

  private whole(table: string): void {
    const batches = this.batches(table, 0);
    while (!batches.next().done);
  }

  /** The rest, a batch at a time beside the recording. `stopping`: the plugin stops, the next start goes on from there. */
  public async rest(stopping: () => boolean): Promise<SalvageReport | undefined> {
    const from = this.place ? Math.max(0, REST.indexOf(this.place.table)) : 0;
    for (const table of REST.slice(from)) {
      const after = this.place?.table === table ? this.place.after : BY_KEY[table] ? '' : 0;
      const batches = this.batches(table, after);
      while (!batches.next().done) {
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
        if (stopping()) return undefined;
      }
    }
    this.close();
    writeFileSync(`${this.file}.json`, JSON.stringify({ ...noteOf(this.file), doneAt: Date.now(), copied: this.report.copied, holes: this.report.holes }));
    this.store.dropMeta(this.key);
    return this.report;
  }

  private *batches(table: string, start: number | string): Generator<void> {
    const columns = this.columns(table);
    if (!columns.length) return;
    const key = BY_KEY[table] ?? 'rowid';
    const list = columns.map((name) => `"${name}"`).join(', ');
    // NOT INDEXED: by the rows themselves, a damaged index hides nothing
    const read = this.from.prepare(`SELECT ${key} AS "_at", ${list} FROM "${table}" NOT INDEXED WHERE ${key} > ? ORDER BY ${key} LIMIT ?`);
    const write = this.store.sql.prepare(`INSERT OR IGNORE INTO "${table}" (${list}) VALUES (${columns.map(() => '?').join(', ')})`);
    let after: number | string | undefined = start;
    while (after !== undefined) {
      const began = performance.now();
      const rows: Row[] = [];
      let last: number | string = after;
      let broken = false;
      let more = false;
      try {
        for (const row of read.iterate(after, BATCH_ROWS) as Iterable<Row>) {
          rows.push(row);
          last = key === 'rowid' ? Number(row._at) : String(row._at);
          more = rows.length >= BATCH_ROWS || performance.now() - began >= BATCH_MS;
          if (more) break;
        }
      } catch (error) {
        if (!damageOf(error)) throw error;
        broken = true;
      }
      if (broken) this.report.holes++;
      const next: number | string | undefined = broken ? (typeof last === 'number' ? this.beyond(read, last) : undefined) : more ? last : undefined;
      this.write(table, columns, rows, write, next ?? last);
      after = next;
      yield;
    }
  }

  private write(table: string, columns: string[], rows: Row[], write: ReturnType<DatabaseSync['prepare']>, after: number | string): void {
    const json = JSON_COLUMN[table];
    const db = this.store.sql;
    db.exec('BEGIN');
    try {
      let copied = 0;
      for (const row of rows) {
        if (json && !readable(row[json])) continue;
        try {
          copied += Number(write.run(...columns.map((name) => row[name])).changes);
        } catch (error) {
          // a value the table does not take (a constraint, SQLITE_CONSTRAINT or _MISMATCH): the row is damaged, not the database
          const code = Number((error as { errcode?: number }).errcode) & 0xff;
          if (code !== 19 && code !== 20) throw error;
        }
      }
      this.report.copied[table] = (this.report.copied[table] ?? 0) + copied;
      // with the rows, in one transaction: a restart neither skips nor doubles any
      if (REST.includes(table)) this.store.setMeta(this.key, JSON.stringify({ table, after, copied: this.report.copied, holes: this.report.holes }));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * The row number to go on after, behind a damaged page: steps that double until a row can be read, then back to where
   * the damage ends. Nothing: no row behind it can be read.
   */
  private beyond(read: ReturnType<DatabaseSync['prepare']>, last: number): number | undefined {
    const fine = (after: number) => {
      try {
        read.all(after, 1);
        return true;
      } catch (error) {
        if (!damageOf(error)) throw error;
        return false;
      }
    };
    let bad = last;
    let step = 1;
    while (!fine(last + step)) {
      bad = last + step;
      step *= 2;
      if (last + step > LAST_ROW) return undefined;
    }
    let good = last + step;
    while (good - bad > 1) {
      const middle = Math.floor((bad + good) / 2);
      if (fine(middle)) good = middle;
      else bad = middle;
    }
    return good;
  }

  /** The columns both have: an older database lacks the newest ones. None when the damaged one does not know the table. */
  private columns(table: string): string[] {
    const of = (db: DatabaseSync) => (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name);
    const wanted = new Set(of(this.store.sql));
    try {
      return of(this.from).filter((name) => wanted.has(name) && name !== NUMBERED[table]);
    } catch (error) {
      if (!damageOf(error)) throw error;
      this.report.holes++;
      return [];
    }
  }
}

function readable(value: Row[string]): boolean {
  if (typeof value !== 'string') return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

/** Damaged files whose rows were copied, but for the newest: each is as big as the database was. */
export function dropOld(dataDir: string): number {
  const folder = damagedFolder(dataDir);
  const files = readdirSync(folder).filter((name) => FILE.test(name)).sort().reverse();
  const old = files.slice(KEPT).filter((name) => noteOf(join(folder, name)).doneAt);
  for (const name of old) for (const part of [...PARTS, '.json']) rmSync(join(folder, name + part), { force: true });
  return old.length;
}

interface NoticeWords {
  title: string;
  damaged: string;
  doneTitle: string;
  done: (events: number, files: number) => string;
  nothing: string;
}

/** What the admins are told, in the language of the server's notices. */
const NOTICES: Record<string, NoticeWords> = {
  ru: {
    title: 'База архива повреждена',
    damaged: 'Запись продолжается в новой базе. События и записи из старой переносятся, это займёт несколько минут. Проверьте диск',
    doneTitle: 'База архива восстановлена',
    done: (events, files) => `Перенесено событий: ${events}, файлов записи: ${files}. Часть могла пропасть. Проверьте диск`,
    nothing: 'Из повреждённой базы ничего не прочиталось: прежние события и записи в архиве не видны. Видео осталось на диске, поможет резервная копия',
  },
  en: {
    title: 'The archive database is damaged',
    damaged: 'Recording goes on in a new database. The events and recordings of the old one are being copied, which takes a few minutes. Check the disk',
    doneTitle: 'The archive database is restored',
    done: (events, files) => `Copied: ${events} events, ${files} recorded files. Some may be lost. Check the disk`,
    nothing: 'Nothing could be read from the damaged database: earlier events and recordings are not shown. The video is still on the disk, a backup helps',
  },
  de: {
    title: 'Die Datenbank des Archivs ist beschädigt',
    damaged:
      'Die Aufnahme läuft in einer neuen Datenbank weiter. Ereignisse und Aufnahmen der alten werden übernommen, das dauert einige Minuten. Prüfen Sie den Datenträger',
    doneTitle: 'Die Datenbank des Archivs ist wiederhergestellt',
    done: (events, files) => `Übernommen: ${events} Ereignisse, ${files} Aufnahmedateien. Einiges kann fehlen. Prüfen Sie den Datenträger`,
    nothing:
      'Aus der beschädigten Datenbank war nichts zu lesen: Frühere Ereignisse und Aufnahmen fehlen im Archiv. Das Video liegt noch auf der Platte, eine Sicherung hilft',
  },
};

export function damageNotice(language: string, report?: SalvageReport): { title: string; body: string } {
  const words = NOTICES[language.slice(0, 2)] ?? NOTICES.en;
  if (!report) return { title: words.title, body: words.damaged };
  const { events = 0, segments = 0 } = report.copied;
  return events || segments ? { title: words.doneTitle, body: words.done(events, segments) } : { title: words.title, body: words.nothing };
}
