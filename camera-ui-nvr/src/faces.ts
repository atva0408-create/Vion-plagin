// Face identities: enrolled people (several pictures + vectors each), faces seen in events that match
// nobody (put together by person, unknown-groups.ts, so the user can name a whole group at once) and faces the
// user chose to ignore. Vectors of different embedding models are never compared.

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Gallery, READABLE } from './gallery.js';
import { readPicture, readPictures } from './pictures.js';
import { DISSOLVED, meanOf, UnknownGroups } from './unknown-groups.js';
import { dot, fromBlob, toBlob } from './vectors.js';

import type { DatabaseSync } from 'node:sqlite';
import type { GalleryPicture, PictureNote, PictureReview } from './gallery.js';
import type { GroupedFace } from './unknown-groups.js';

export interface FaceMatchResult {
  identity: string;
  score: number;
}

/**
 * A face as the server of VION 2.3.0 asks about it: who it is (`identity`), or, when it is nobody for sure, whom it
 * came closest to. The server names a person only after several faces agree and shows the rest in the event trace.
 */
export interface FaceNearestResult {
  identity?: string;
  score?: number;
  closest?: string;
  closestScore?: number;
  runnerUp?: string;
  runnerUpScore?: number;
}

export interface FaceProfile {
  name: string;
  imageCount: number;
  createdAt: number;
  updatedAt: number;
  thumbnail?: Uint8Array;
  /** how many of the pictures do the person no good (getFaceImages says which and why) */
  toReview?: number;
}

export interface FaceImageData {
  id: string;
  jpeg: Uint8Array;
  confidence?: number;
  /** why the picture does the person no good */
  note?: PictureNote;
  /** the person it is more like */
  like?: string;
}

export interface UnknownFace {
  id: string;
  cameraId: string;
  timestamp: number;
  embeddingModel: string;
  confidence?: number;
  clusterId?: string;
  embedding?: number[];
  thumbnail?: Uint8Array;
  /** whom the face, or its whole group, is probably: for the user to confirm, nobody is named by it */
  looksLike?: { name: string; score: number };
}

export interface IgnoredFace {
  id: string;
  cameraId: string;
  timestamp: number;
  embeddingModel: string;
  thumbnail?: Uint8Array;
}

/** What the server (2.6.88) says about a face besides its vector, which is then the mean of the faces of the passage. */
export interface FacePassage {
  /** how sure the points of the clearest one were found, 0-1 */
  quality?: number;
  /** from when to when it was in the picture, ms */
  seen?: [number, number];
}

/** Where an unknown face was seen, to relabel the event once it gets a name. */
export interface FaceSighting {
  eventId: string;
  seg: number;
  attr: number;
}

/** Cosine thresholds for a match (ArcFace/FaceNet 512-d, unit vectors). */
export const SENSITIVITY: Record<string, number> = { strict: 0.55, balanced: 0.45, relaxed: 0.38 };
/** Two people this close to a face are both as likely: the face is given to neither (matchNearest). */
const AMBIGUOUS_MARGIN = 0.03;
// A close competitor needs a second, distinct picture supporting the lead. A decisive match still works
// for a profile with just one photo. Keep this independent of the selected minimum for a positive match.
const CLEAR_LEAD = 0.15;
/** A new unknown face this similar to an ignored one is dropped. */
const IGNORE_SIMILARITY = 0.5;
/** Unknown faces kept at most (oldest go first). */
const MAX_UNKNOWN = 5000;
/** Faces of an earlier version are grouped this long at a time, and the pause after it: the video goes through the same thread. */
const SETTLE_MS = 15;
const SETTLE_PAUSE_MS = 30;

interface UnknownRow {
  id: string;
  camera_id: string;
  event_id: string;
  seg: number;
  attr: number;
  ts: number;
  model: string;
  vec: Uint8Array;
  confidence: number | null;
  cluster_id: string | null;
  ignored: number;
  quality: number | null;
  seen_from: number | null;
  seen_to: number | null;
  apart_from: string | null;
  settled: number;
}

// Check the float32 representation too (overflow / underflow at the model boundary).
function unitFace(v: Float32Array): Float32Array | undefined {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  if (!Number.isFinite(sum) || sum === 0) return undefined;
  const norm = Math.sqrt(sum);
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

function faceVector(embedding: number[] | Float32Array): Float32Array | undefined {
  if ((!Array.isArray(embedding) && !(embedding instanceof Float32Array)) || !embedding.every(Number.isFinite)) return undefined;
  return unitFace(Float32Array.from(embedding));
}

/** The unit vector of a stored face, nothing when the row is damaged. */
export function storedFace(blob: Uint8Array): Float32Array | undefined {
  return blob instanceof Uint8Array && blob.byteLength % 4 === 0 ? unitFace(fromBlob(blob)) : undefined;
}

function reference(embedding: number[] | Float32Array): Uint8Array {
  const vec = faceVector(embedding);
  if (!vec) throw new Error('Invalid face embedding');
  return toBlob(vec);
}

export class FaceStore {
  private readonly knownDir: string;
  private readonly unknownDir: string;
  private gallery?: { model: string; version: number; rows: { name: string; vec: Float32Array }[] };
  /** Counts the changes of the unknown faces: the groups read before one are not written after it (settle). */
  private unknownChanges = 0;

  constructor(
    private readonly db: DatabaseSync,
    dir: string,
  ) {
    this.knownDir = join(dir, 'known');
    this.unknownDir = join(dir, 'unknown');
    mkdirSync(this.knownDir, { recursive: true });
    mkdirSync(this.unknownDir, { recursive: true });
    db.exec(`
      CREATE TABLE IF NOT EXISTS faces (name TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS face_images (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        model TEXT NOT NULL,
        vec BLOB NOT NULL,
        confidence REAL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS face_images_name ON face_images (name);
      CREATE TABLE IF NOT EXISTS unknown_faces (
        id TEXT PRIMARY KEY,
        camera_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        seg INTEGER NOT NULL,
        attr INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        model TEXT NOT NULL,
        vec BLOB NOT NULL,
        confidence REAL,
        cluster_id TEXT,
        ignored INTEGER NOT NULL DEFAULT 0,
        UNIQUE (event_id, seg, attr)
      );
      CREATE INDEX IF NOT EXISTS unknown_faces_ts ON unknown_faces (ignored, ts);
      CREATE TABLE IF NOT EXISTS face_sightings (
        event_id TEXT NOT NULL,
        seg INTEGER NOT NULL,
        attr INTEGER NOT NULL,
        model TEXT NOT NULL,
        vec BLOB NOT NULL,
        confidence REAL,
        PRIMARY KEY (event_id, seg, attr)
      );
    `);
    // 0.25.37
    this.addColumns('face_images', { quality: 'REAL' });
    // ts: when it was seen
    this.addColumns('face_sightings', { quality: 'REAL', ts: 'INTEGER' });
    this.addColumns('unknown_faces', {
      quality: 'REAL',
      seen_from: 'INTEGER',
      seen_to: 'INTEGER',
      // the group the user took the face out of
      apart_from: 'TEXT',
      // 0: kept by an earlier version, which compared face by face (settle)
      settled: 'INTEGER NOT NULL DEFAULT 0',
    });
  }

  private addColumns(table: string, columns: Record<string, string>): void {
    const has = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name));
    for (const [name, type] of Object.entries(columns)) if (!has.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  // ------------------------------------------------------------------ matching

  public match(embeddings: number[][], model: string, sensitivity = 'balanced'): (FaceMatchResult | null)[] {
    // Rescans and older clients must abstain on exactly the same faces as live recognition.
    return this.matchNearest(embeddings, model, sensitivity).map((m) =>
      m?.identity && m.score !== undefined ? { identity: m.identity, score: m.score } : null,
    );
  }

  /**
   * As match(), and a face that is not named still says whom it came closest to. A face that passes the bar of two
   * people and is about as close to both is not named either: one picture of a look-alike was enough to give a
   * person the wrong name for as long as the camera followed them.
   */
  public matchNearest(embeddings: number[][], model: string, sensitivity = 'balanced'): (FaceNearestResult | null)[] {
    const threshold = Object.hasOwn(SENSITIVITY, sensitivity) ? SENSITIVITY[sensitivity] : SENSITIVITY.balanced;
    const known = this.knownVectors(model);
    const round = (score: number) => Math.round(score * 1000) / 1000;
    return embeddings.map((embedding) => {
      const v = known.length ? faceVector(embedding) : undefined;
      if (!v) return null;
      const people = new Map<string, number>();
      const support = new Map<string, number>();
      const third = new Map<string, number>();
      for (const k of known) {
        if (v.length !== k.vec.length) continue;
        const score = dot(v, k.vec);
        const best = people.get(k.name) ?? -Infinity;
        if (score > best) people.set(k.name, score);
        const other = Math.min(best, score);
        const backup = support.get(k.name) ?? -Infinity;
        if (other > backup) support.set(k.name, other);
        const next = Math.min(backup, other);
        if (next > (third.get(k.name) ?? -Infinity)) third.set(k.name, next);
      }
      const [first, second] = [...people].sort((a, b) => b[1] - a[1]);
      if (!first) return null;
      const runnerUp = second ? { runnerUp: second[0], runnerUpScore: round(second[1]) } : {};
      const lead = second ? first[1] - second[1] : Infinity;
      const contested = second && second[1] >= SENSITIVITY.relaxed && lead < CLEAR_LEAD;
      // In a larger gallery a weak leader gets many chances to win by accident. When another
      // profile is plausible, require corroboration beyond a near tie, never lower the user's bar.
      const backup = support.get(first[0]) ?? -Infinity;
      const thirdScore = third.get(first[0]);
      const weakLead = first[1] < SENSITIVITY.strict && thirdScore !== undefined;
      const likeBoth =
        lead < AMBIGUOUS_MARGIN ||
        (contested && (backup <= second[1] || (weakLead && (backup - second[1] < AMBIGUOUS_MARGIN || thirdScore <= second[1]))));
      if (first[1] >= threshold && !likeBoth) return { identity: first[0], score: round(first[1]), ...runnerUp };
      return { closest: first[0], closestScore: round(first[1]), ...runnerUp };
    });
  }

  private knownVectors(model: string): { name: string; vec: Float32Array }[] {
    // Keep only the active model. Local writes invalidate it below, other connections change data_version.
    const version = (this.db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version;
    if (this.gallery?.model === model && this.gallery.version === version && !this.db.isTransaction) return this.gallery.rows;
    // Re-enrolling the same vector cannot provide independent support. Ignore malformed legacy rows.
    const rows = this.db.prepare('SELECT DISTINCT name, vec FROM face_images WHERE model = ?').all(model) as { name: string; vec: Uint8Array }[];
    const vectors = rows.flatMap(({ name, vec }) => {
      const unit = storedFace(vec);
      return unit ? [{ name, vec: unit }] : [];
    });
    if (!this.db.isTransaction) this.gallery = { model, version, rows: vectors };
    return vectors;
  }

  // --------------------------------------------------------------- known faces

  public enroll(name: string, model: string, embedding: number[] | Float32Array, jpeg: Uint8Array | undefined, confidence?: number, quality?: number): string {
    const now = Date.now();
    const clean = name.trim();
    if (!clean) throw new Error('Face name is empty');
    const blob = reference(embedding);
    this.db
      .prepare('INSERT INTO faces (name, created_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET updated_at = excluded.updated_at')
      .run(clean, now, now);
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO face_images (id, name, model, vec, confidence, created_at, quality) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, clean, model, blob, confidence ?? null, now, quality ?? null);
    this.gallery = undefined;
    if (jpeg?.length) writeFileSync(join(this.knownDir, `${id}.jpg`), jpeg);
    return id;
  }

  /** The people with the picture each is shown by. */
  public async knownProfiles(): Promise<FaceProfile[]> {
    return Promise.all(this.listKnown().map(async (profile) => ({ ...profile, thumbnail: await this.firstPicture(profile.name) })));
  }

  public listKnown(): FaceProfile[] {
    const rows = this.db
      .prepare(
        `SELECT f.name, f.created_at, f.updated_at, COUNT(i.id) AS n, MIN(i.id) AS first
         FROM faces f LEFT JOIN face_images i ON i.name = f.name GROUP BY f.name ORDER BY f.name COLLATE NOCASE`,
      )
      .all() as { name: string; created_at: number; updated_at: number; n: number; first: string | null }[];
    const review = new Map<string, number>();
    for (const { name } of this.review().values()) review.set(name, (review.get(name) ?? 0) + 1);
    return rows.map((r) => ({
      name: r.name,
      imageCount: Number(r.n),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      ...(review.has(r.name) ? { toReview: review.get(r.name) } : {}),
    }));
  }

  /** The enrolled pictures that do their person no good, by the vectors of the model used last. */
  private review(): Map<string, PictureReview & { name: string }> {
    const last = this.db.prepare('SELECT model FROM face_images ORDER BY created_at DESC, rowid DESC LIMIT 1').get() as { model: string } | undefined;
    if (!last) return new Map();
    const pictures = this.pictures(last.model);
    const names = new Map(pictures.map((picture) => [picture.id, picture.name]));
    return new Map([...new Gallery(pictures).review()].map(([id, review]) => [id, { ...review, name: names.get(id)! }]));
  }

  private pictures(model: string): GalleryPicture[] {
    const rows = this.db.prepare('SELECT id, name, vec, quality FROM face_images WHERE model = ?').all(model) as {
      id: string;
      name: string;
      vec: Uint8Array;
      quality: number | null;
    }[];
    return rows.flatMap(({ id, name, vec, quality }) => {
      const unit = storedFace(vec);
      return unit ? [{ id, name, vec: unit, quality: quality ?? undefined }] : [];
    });
  }

  private async firstPicture(name: string): Promise<Uint8Array | undefined> {
    const ids = this.db.prepare('SELECT id FROM face_images WHERE name = ? ORDER BY created_at').all(name) as { id: string }[];
    for (const { id } of ids) {
      const jpeg = await readPicture(join(this.knownDir, `${id}.jpg`)).catch(() => undefined);
      if (jpeg) return jpeg;
    }
    return undefined;
  }

  public images(name: string): FaceImageData[] {
    const review = this.review();
    return (this.db.prepare('SELECT id, confidence FROM face_images WHERE name = ? ORDER BY created_at').all(name) as { id: string; confidence: number | null }[])
      .map((r) => {
        const { note, like } = review.get(r.id) ?? {};
        return {
          id: r.id,
          jpeg: this.read(join(this.knownDir, `${r.id}.jpg`)) ?? new Uint8Array(),
          confidence: r.confidence ?? undefined,
          ...(note ? { note } : {}),
          ...(like ? { like } : {}),
        };
      })
      .filter((i) => i.jpeg.length);
  }

  public removeImage(name: string, imageId: string): void {
    if (!this.db.prepare('DELETE FROM face_images WHERE id = ? AND name = ?').run(imageId, name).changes) return;
    this.gallery = undefined;
    rmSync(join(this.knownDir, `${imageId}.jpg`), { force: true });
  }

  public deleteFace(name: string): void {
    for (const { id } of this.db.prepare('SELECT id FROM face_images WHERE name = ?').all(name) as { id: string }[]) {
      rmSync(join(this.knownDir, `${id}.jpg`), { force: true });
    }
    this.db.prepare('DELETE FROM face_images WHERE name = ?').run(name);
    this.gallery = undefined;
    this.db.prepare('DELETE FROM faces WHERE name = ?').run(name);
  }

  /** Known pictures and their models, for re-embedding after a model change. */
  public knownPictures(): { id: string; name: string; model: string; jpeg?: Uint8Array }[] {
    return (this.db.prepare('SELECT id, name, model FROM face_images').all() as { id: string; name: string; model: string }[]).map((r) => ({
      ...r,
      jpeg: this.read(join(this.knownDir, `${r.id}.jpg`)),
    }));
  }

  /** Adds a vector for another model to an enrolled picture (kept alongside the old one). */
  public addModelVector(sourceId: string, name: string, model: string, embedding: number[]): void {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO face_images (id, name, model, vec, confidence, created_at) VALUES (?, ?, ?, ?, NULL, ?)')
      .run(id, name, model, reference(embedding), Date.now());
    this.gallery = undefined;
    const jpeg = this.read(join(this.knownDir, `${sourceId}.jpg`));
    if (jpeg) writeFileSync(join(this.knownDir, `${id}.jpg`), jpeg);
  }

  public nameHasModel(name: string, model: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM face_images WHERE name = ? AND model = ? LIMIT 1').get(name, model);
  }

  public hasModel(model: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM face_images WHERE model = ? LIMIT 1').get(model);
  }

  // ------------------------------------------------------------------ sightings

  /** The vector of every face seen in an event, so a later correction can teach the person. */
  public recordSighting(s: FaceSighting, model: string, embedding: number[], confidence?: number, quality?: number, ts?: number): boolean {
    const vec = faceVector(embedding);
    if (!vec) return false;
    this.db
      .prepare('INSERT OR REPLACE INTO face_sightings (event_id, seg, attr, model, vec, confidence, quality, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(s.eventId, s.seg, s.attr, model, toBlob(vec), confidence ?? null, quality ?? null, ts ?? null);
    return true;
  }

  public sighting(s: FaceSighting): { model: string; vec: Float32Array; confidence?: number; quality?: number } | undefined {
    const row = this.db
      .prepare('SELECT model, vec, confidence, quality FROM face_sightings WHERE event_id = ? AND seg = ? AND attr = ?')
      .get(s.eventId, s.seg, s.attr) as { model: string; vec: Uint8Array; confidence: number | null; quality: number | null } | undefined;
    const vec = row && storedFace(row.vec);
    return row && vec ? { model: row.model, vec, confidence: row.confidence ?? undefined, quality: row.quality ?? undefined } : undefined;
  }

  // ------------------------------------------------------------- unknown faces

  /**
   * Records a face nobody matched. Returns false when it was ignored or already known. A face is sent as soon as there is
   * one and again when more of the passage were read: the later vector takes the place of the first.
   */
  public addUnknown(
    face: FaceSighting &
      FacePassage & {
        cameraId: string;
        ts: number;
        model: string;
        embedding: number[];
        confidence?: number;
        jpeg?: Uint8Array;
      },
  ): boolean {
    const existing = this.db.prepare('SELECT id, vec, ignored FROM unknown_faces WHERE event_id = ? AND seg = ? AND attr = ?').get(face.eventId, face.seg, face.attr) as
      Pick<UnknownRow, 'id' | 'vec' | 'ignored'> | undefined;
    const vec = faceVector(face.embedding);
    if (existing) {
      const missing = !existsSync(this.unknownPath(existing.id));
      const better = vec && !existing.ignored && !Buffer.from(existing.vec).equals(toBlob(vec));
      if (better && this.isIgnored(face.model, vec)) {
        this.deleteUnknown([existing.id]);
        return false;
      }
      if (face.jpeg?.length && (missing || better)) writeFileSync(this.unknownPath(existing.id), face.jpeg);
      if (better) this.replaceUnknown(existing.id, face, vec);
      return false;
    }
    if (!vec || this.isIgnored(face.model, vec)) return false;

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO unknown_faces (id, camera_id, event_id, seg, attr, ts, model, vec, confidence, ignored, quality, seen_from, seen_to, settled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1)`,
      )
      .run(
        id,
        face.cameraId,
        face.eventId,
        face.seg,
        face.attr,
        face.ts,
        face.model,
        toBlob(vec),
        face.confidence ?? null,
        face.quality ?? null,
        face.seen?.[0] ?? null,
        face.seen?.[1] ?? null,
      );
    this.unknownChanges++;
    if (face.jpeg?.length) writeFileSync(this.unknownPath(id), face.jpeg);
    this.group(id, face.model);
    this.trimUnknown();
    return true;
  }

  private replaceUnknown(id: string, face: FacePassage & { model: string; confidence?: number }, vec: Float32Array): void {
    this.db
      .prepare('UPDATE unknown_faces SET model = ?, vec = ?, confidence = ?, quality = ?, seen_from = ?, seen_to = ? WHERE id = ?')
      .run(face.model, toBlob(vec), face.confidence ?? null, face.quality ?? null, face.seen?.[0] ?? null, face.seen?.[1] ?? null, id);
    this.unknownChanges++;
    this.group(id, face.model);
  }

  private isIgnored(model: string, vec: Float32Array): boolean {
    for (const row of this.db.prepare('SELECT vec FROM unknown_faces WHERE model = ? AND ignored = 1').iterate(model)) {
      const other = storedFace((row as unknown as UnknownRow).vec);
      if (other?.length === vec.length && dot(vec, other) >= IGNORE_SIMILARITY) return true;
    }
    return false;
  }

  /** Puts a face that is new or was seen better with the faces of the same person. */
  private group(id: string, model: string): void {
    const faces = this.groupedFaces(model);
    const face = faces.find((other) => other.id === id);
    // a face nothing can be told from stays by itself, and it stands in nobody's way
    if (!face) return;
    this.saveGroups(new UnknownGroups(faces.filter((other) => other !== face || face.group), randomUUID).place(face));
  }

  /** The faces to compare: without the unreadable ones and, for settle, without those that wait for their turn. */
  private groupedFaces(model: string, settled = false): GroupedFace[] {
    const rows = this.db
      .prepare('SELECT * FROM unknown_faces WHERE model = ? AND ignored = 0 ORDER BY ts, rowid')
      .all(model) as unknown as UnknownRow[];
    return rows.flatMap((row) => {
      const vec = storedFace(row.vec);
      if (!vec || (!row.cluster_id && ((row.quality !== null && row.quality < READABLE) || (settled && !row.settled)))) return [];
      return [
        {
          id: row.id,
          vec,
          slot: `${row.event_id}:${row.seg}`,
          group: row.cluster_id ?? undefined,
          seen: row.seen_from !== null && row.seen_to !== null ? ([row.seen_from, row.seen_to] as [number, number]) : undefined,
          apartFrom: row.apart_from ?? undefined,
        },
      ];
    });
  }

  private saveGroups({ moved, joined }: ReturnType<UnknownGroups['place']>): void {
    const move = this.db.prepare('UPDATE unknown_faces SET cluster_id = ? WHERE id = ?');
    for (const face of moved) move.run(face.group ?? null, face.id);
    const apart = this.db.prepare('UPDATE unknown_faces SET apart_from = ? WHERE apart_from = ?');
    for (const [from, into] of joined) apart.run(into, from);
    if (moved.length) this.unknownChanges++;
  }

  /**
   * The faces an earlier version left without a group are looked at again, once. A group it made stays as it is or
   * grows; what the user puts in order meanwhile is read again before the next portion.
   */
  public async settle(stopped = () => false): Promise<void> {
    const waiting = this.db.prepare('SELECT id, model FROM unknown_faces WHERE settled = 0 ORDER BY model, ts, rowid LIMIT 1');
    const done = this.db.prepare('UPDATE unknown_faces SET settled = 1 WHERE id = ?');
    this.db.prepare('UPDATE unknown_faces SET settled = 1 WHERE settled = 0 AND (ignored = 1 OR cluster_id IS NOT NULL OR quality < ?)').run(READABLE);
    for (;;) {
      const next = waiting.get() as { id: string; model: string } | undefined;
      if (!next) return;
      const groups = new UnknownGroups(this.groupedFaces(next.model, true), randomUUID);
      const seen = new Set((this.db.prepare('SELECT id FROM unknown_faces WHERE settled = 1').all() as { id: string }[]).map((row) => row.id));
      const queue = this.groupedFaces(next.model).filter((face) => !seen.has(face.id));
      // one whose vector cannot be read has no turn
      if (queue[0]?.id !== next.id) done.run(next.id);
      let at = 0;
      while (at < queue.length) {
        const until = performance.now() + SETTLE_MS;
        this.db.exec('BEGIN IMMEDIATE');
        try {
          do {
            const face = queue[at++];
            this.saveGroups(groups.place(face));
            done.run(face.id);
          } while (at < queue.length && performance.now() < until);
          this.db.exec('COMMIT');
        } catch (error) {
          this.db.exec('ROLLBACK');
          throw error;
        }
        const { unknownChanges } = this;
        await new Promise((resolve) => setTimeout(resolve, SETTLE_PAUSE_MS));
        if (stopped()) return;
        if (this.unknownChanges !== unknownChanges) break;
      }
    }
  }

  private trimUnknown(): void {
    const over = Number((this.db.prepare('SELECT COUNT(*) AS n FROM unknown_faces WHERE ignored = 0').get() as { n: number }).n) - MAX_UNKNOWN;
    if (over <= 0) return;
    const old = this.db.prepare('SELECT id FROM unknown_faces WHERE ignored = 0 ORDER BY ts LIMIT ?').all(over) as { id: string }[];
    this.deleteUnknown(old.map((r) => r.id));
  }

  public listUnknown(limit = 500, withPictures = true, withEmbedding = true): UnknownFace[] {
    const rows = this.db.prepare('SELECT * FROM unknown_faces WHERE ignored = 0 ORDER BY ts DESC LIMIT ?').all(limit) as unknown as UnknownRow[];
    const people = this.probably(rows);
    return rows.map((r) => {
      const vec = withEmbedding ? storedFace(r.vec) : undefined;
      const looksLike = people.get(r.cluster_id ?? r.id);
      return {
        id: r.id,
        cameraId: r.camera_id,
        timestamp: r.ts,
        embeddingModel: r.model,
        confidence: r.confidence ?? undefined,
        clusterId: r.cluster_id ?? undefined,
        embedding: vec ? Array.from(vec) : undefined,
        thumbnail: withPictures ? this.read(this.unknownPath(r.id)) : undefined,
        ...(looksLike ? { looksLike } : {}),
      };
    });
  }

  /** Whom the faces are probably, by their group or, without one, by their id. A group is asked about as a whole. */
  private probably(rows: Pick<UnknownRow, 'id' | 'cluster_id' | 'model' | 'vec'>[]): Map<string, { name: string; score: number }> {
    const groups = new Map<string, { model: string; faces: Float32Array[] }>();
    for (const row of rows) {
      const vec = storedFace(row.vec);
      if (!vec) continue;
      const key = row.cluster_id ?? row.id;
      const group = groups.get(key) ?? { model: row.model, faces: [] };
      groups.set(key, group);
      if (group.model === row.model && (!group.faces.length || group.faces[0].length === vec.length)) group.faces.push(vec);
    }
    const galleries = new Map<string, Gallery>();
    const found = new Map<string, { name: string; score: number }>();
    for (const [key, { model, faces }] of groups) {
      const gallery = galleries.get(model) ?? new Gallery(this.pictures(model));
      galleries.set(model, gallery);
      const person = gallery.probably(meanOf(faces), faces.length);
      if (person) found.set(key, person);
    }
    return found;
  }

  /** The unknown faces with the event they were seen in, newest first: the assistant names and ignores them by event. */
  public unknownSightings(
    limit = 500,
  ): { id: string; eventId: string; seg: number; attr: number; cameraId: string; timestamp: number; clusterId?: string; looksLike?: string }[] {
    const rows = this.db.prepare('SELECT * FROM unknown_faces WHERE ignored = 0 ORDER BY ts DESC LIMIT ?').all(limit) as unknown as UnknownRow[];
    const people = this.probably(rows);
    return rows.map((r) => ({
      id: r.id,
      eventId: r.event_id,
      seg: r.seg,
      attr: r.attr,
      cameraId: r.camera_id,
      timestamp: r.ts,
      ...(r.cluster_id ? { clusterId: r.cluster_id } : {}),
      ...(people.has(r.cluster_id ?? r.id) ? { looksLike: people.get(r.cluster_id ?? r.id)!.name } : {}),
    }));
  }

  public listIgnored(withPictures = true): IgnoredFace[] {
    const rows = this.db.prepare('SELECT * FROM unknown_faces WHERE ignored = 1 ORDER BY ts DESC').all() as unknown as UnknownRow[];
    return rows.map((r) => ({
      id: r.id,
      cameraId: r.camera_id,
      timestamp: r.ts,
      embeddingModel: r.model,
      thumbnail: withPictures ? this.read(this.unknownPath(r.id)) : undefined,
    }));
  }

  public async thumbnails(ids: string[]): Promise<Record<string, Uint8Array>> {
    return Object.fromEntries(await readPictures(ids.map((id) => [id, this.unknownPath(id)])));
  }

  public deleteUnknown(ids: string[]): void {
    const del = this.db.prepare('DELETE FROM unknown_faces WHERE id = ?');
    this.unknownChanges++;
    for (const id of ids) {
      del.run(id);
      rmSync(this.unknownPath(id), { force: true });
    }
  }

  public idsWhere(where: 'all' | 'ungrouped' | { cluster: string }, ignored = 0): string[] {
    const sql =
      where === 'all'
        ? 'SELECT id FROM unknown_faces WHERE ignored = ?'
        : where === 'ungrouped'
          ? 'SELECT id FROM unknown_faces WHERE ignored = ? AND cluster_id IS NULL'
          : 'SELECT id FROM unknown_faces WHERE ignored = ? AND cluster_id = ?';
    const args: (string | number)[] = typeof where === 'object' ? [ignored, where.cluster] : [ignored];
    return (this.db.prepare(sql).all(...args) as { id: string }[]).map((r) => r.id);
  }

  /** The user took faces out of a group: they stay out of it, and with nobody left in it out of one group with each other. */
  public removeFromCluster(ids: string[]): void {
    const groupOf = this.db.prepare('SELECT cluster_id FROM unknown_faces WHERE id = ?');
    const groups = new Set(ids.map((id) => (groupOf.get(id) as { cluster_id: string | null } | undefined)?.cluster_id));
    const upd = this.db.prepare('UPDATE unknown_faces SET apart_from = COALESCE(cluster_id, apart_from), cluster_id = NULL, settled = 1 WHERE id = ?');
    this.unknownChanges++;
    for (const id of ids) upd.run(id);
    const left = this.db.prepare('SELECT 1 FROM unknown_faces WHERE cluster_id = ? LIMIT 1');
    const dissolve = this.db.prepare('UPDATE unknown_faces SET apart_from = ? WHERE apart_from = ?');
    for (const group of groups) if (group && !left.get(group)) dissolve.run(DISSOLVED + group, group);
  }

  public ignore(ids: string[]): void {
    const upd = this.db.prepare('UPDATE unknown_faces SET ignored = 1, cluster_id = NULL WHERE id = ?');
    this.unknownChanges++;
    for (const id of ids) upd.run(id);
  }

  /** Moves unknown faces to a person: their vectors and pictures become enrolled pictures. */
  public enrollUnknown(name: string, ids: string[]): FaceSighting[] {
    const sightings: FaceSighting[] = [];
    const enrolled: string[] = [];
    for (const id of new Set(ids)) {
      const row = this.db.prepare('SELECT * FROM unknown_faces WHERE id = ?').get(id) as unknown as UnknownRow | undefined;
      if (!row) continue;
      const vec = storedFace(row.vec);
      if (!vec) continue;
      this.enroll(name, row.model, vec, this.read(this.unknownPath(id)), row.confidence ?? undefined, row.quality ?? undefined);
      enrolled.push(id);
      sightings.push({ eventId: row.event_id, seg: row.seg, attr: row.attr });
    }
    this.deleteUnknown(enrolled);
    return sightings;
  }

  /** Unknown faces that now match an enrolled person: removed from the list, returned for relabeling. */
  public rescan(sensitivity = 'balanced'): (FaceSighting & { identity: string })[] {
    const found: (FaceSighting & { identity: string })[] = [];
    const rows = this.db.prepare('SELECT * FROM unknown_faces WHERE ignored = 0').all() as unknown as UnknownRow[];
    const byModel = new Map<string, UnknownRow[]>();
    for (const r of rows) {
      const list = byModel.get(r.model) ?? [];
      list.push(r);
      byModel.set(r.model, list);
    }
    for (const [model, list] of byModel) {
      const matches = this.match(
        list.map((r) => Array.from(storedFace(r.vec) ?? [])),
        model,
        sensitivity,
      );
      matches.forEach((m, i) => {
        if (!m) return;
        const r = list[i];
        found.push({ eventId: r.event_id, seg: r.seg, attr: r.attr, identity: m.identity });
      });
    }
    return found;
  }

  public deleteUnknownAt(sightings: FaceSighting[]): void {
    const pending = this.db.prepare('SELECT id FROM unknown_faces WHERE ignored = 0 AND event_id = ? AND seg = ? AND attr = ?');
    const ids = sightings
      .map((s) => pending.get(s.eventId, s.seg, s.attr) as { id: string } | undefined)
      .filter((r): r is { id: string } => !!r)
      .map((r) => r.id);
    this.deleteUnknown(ids);
  }

  /** Queue the pictures in the same transaction. An unlink cannot be rolled back with SQLite. */
  public deleteForEvents(eventIds: string[], queue: (id: string) => void): void {
    const del = this.db.prepare('DELETE FROM unknown_faces WHERE id = ?');
    this.unknownChanges++;
    for (const eventId of eventIds) {
      this.db.prepare('DELETE FROM face_sightings WHERE event_id = ?').run(eventId);
      const ids = (this.db.prepare('SELECT id FROM unknown_faces WHERE event_id = ? AND ignored = 0').all(eventId) as { id: string }[]).map((r) => r.id);
      for (const id of ids) {
        del.run(id);
        queue(id);
      }
    }
  }

  public unknownPath(id: string): string {
    return join(this.unknownDir, `${id.replace(/[^\w-]/g, '_')}.jpg`);
  }

  private read(path: string): Uint8Array | undefined {
    try {
      return new Uint8Array(readFileSync(path));
    } catch {
      return undefined;
    }
  }
}
