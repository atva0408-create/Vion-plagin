// The moments of one face, for the people search (people.ts). Re-ID tells clothes and build: another day, in other
// clothes, the same person is as far as a stranger (measured on the recorder 2027-01-01: of the pairs of moments of one face
// 18 % were as alike by the clothes as the most alike tenth of the pairs of strangers). A face tells them apart, and is also read on cameras nobody
// gave re-ID to. Every face of an event is filed by faces.ts (`face_sightings`); here they are held as int8 (vector-index.ts) and asked.

import { storedFace } from './faces.js';
import { inPortions } from './portions.js';
import { VectorIndex } from './vector-index.js';
import { dot, normalize } from './vectors.js';

import type { DatabaseSync } from 'node:sqlite';
import type { IndexFilter, IndexHit } from './vector-index.js';

/**
 * Two pictures of faces this alike are of one person (faces.ts groups by the same): 0.01 % of strangers are over 0.45
 * (XQLFW), none of 1787 pairs of moments with two different names on the recorder over this.
 */
export const SAME_FACE = 0.5;
/**
 * A moment the recorder itself gave the name asked for is looked for from here: it names by several looks together, and
 * of the pairs of moments of one name only 34 of 420 were over SAME_FACE.
 */
export const NAMED_FACE = 0.3;
/** The moments under SAME_FACE whose events are read for the name: a read is a seek of the disk. */
export const NAMED_MOST = 100;
/** Two faces less alike than this are of two people, whatever they wear (the server's face-tracks.ts takes the same). */
export const OTHER_FACE = 0.1;
/** The last rows are read again each time: what changed them without a word here is caught up with. */
const READ_AGAIN = 200;
/**
 * The pictures asked with: all of them, until there are so many faces to ask that it would take seconds (100 000 faces
 * with the 50 pictures of a person: 4.9 s). Then those that differ most from each other.
 */
const ASKED_MOST = 64;
const ASKED_LEAST = 12;
const ASKED_WORK = 2_000_000;
/**
 * A face filed before 0.25.37 does not say when it was seen: the start of its event is taken, and the time asked for is
 * looked through from so long before it. In an event longer than that the segment is asked, which reads the whole event.
 */
const EVENT_BEFORE_MS = 3_600_000;

export interface FaceMoment {
  eventId: string;
  seg: number;
  attr: number;
}

export interface FaceMomentHit extends FaceMoment {
  cameraId: string;
  /** raw cosine */
  score: number;
}

export interface AskedFace {
  model: string;
  vec: Float32Array;
  /** how well the embedder reads the picture; not known for one filed before 0.25.37 */
  quality?: number;
}

interface Row {
  id: number | bigint;
  model: string;
  vec: Uint8Array;
  at: number | null;
  camera_id: string | null;
}

/** Faces of one model and length are compared. */
const kindOf = (model: string, vec: Float32Array) => `${model}/${vec.length}`;

/** Up to `most` of the vectors, the first one and then each time the one least like those taken. */
export function mostDifferent(vectors: Float32Array[], most: number): Float32Array[] {
  if (vectors.length <= most) return vectors;
  const nearest = vectors.map(() => -Infinity);
  const taken: Float32Array[] = [];
  for (let next = 0; taken.length < most; next = nearest.indexOf(Math.min(...nearest))) {
    const last = vectors[next];
    taken.push(last);
    vectors.forEach((vec, i) => (nearest[i] = i === next ? Infinity : Math.max(nearest[i], dot(vec, last))));
  }
  return taken;
}

export class FaceMoments {
  /** the faces of each model, by their row in `face_sightings` */
  private readonly indexes = new Map<string, VectorIndex>();
  private last = 0;
  private reading: Promise<void> = Promise.resolve();

  constructor(private readonly db: DatabaseSync) {}

  /** The faces filed since the last time are read; the first time all of them, a portion at a time. */
  public read(): Promise<void> {
    const run = this.reading
      .catch(() => undefined)
      .then(() => {
        const from = Math.max(0, this.last - READ_AGAIN);
        const select = this.db.prepare(
          `SELECT f.rowid AS id, f.model, f.vec, e.camera_id, COALESCE(
             f.ts,
             CASE WHEN e.end_ms - e.start_ms > ${EVENT_BEFORE_MS} AND json_valid(e.data) THEN json_extract(e.data, '$.segments[' || f.seg || '].firstSeen') END,
             e.start_ms) AS at
           FROM face_sightings f LEFT JOIN events e ON e.id = f.event_id WHERE f.rowid > ? ORDER BY f.rowid LIMIT ?`,
        );
        return inPortions(
          (after, limit) => select.iterate(Math.max(after, from), limit) as unknown as Iterable<Row>,
          (row) => {
            const id = Number(row.id);
            const vec = storedFace(row.vec);
            const kind = vec && kindOf(row.model, vec);
            // filed again by another model
            for (const [other, index] of this.indexes) if (other !== kind) index.remove(id);
            if (vec && kind && row.camera_id !== null && row.at !== null) {
              let index = this.indexes.get(kind);
              if (!index) {
                index = new VectorIndex(vec.length);
                this.indexes.set(kind, index);
              }
              index.add(id, vec, row.at, row.camera_id);
            }
            this.last = Math.max(this.last, id);
            return id;
          },
        );
      });
    this.reading = run;
    return run;
  }

  public get count(): number {
    return [...this.indexes.values()].reduce((sum, index) => sum + index.count, 0);
  }

  /** The pictures kept of a person under «Лица»: their face from several sides. */
  public ofPerson(name: string): AskedFace[] {
    const rows = this.db.prepare('SELECT model, vec FROM face_images WHERE name = ?').all(name) as unknown as { model: string; vec: Uint8Array }[];
    return rows.flatMap((row) => {
      const vec = storedFace(row.vec);
      return vec ? [{ model: row.model, vec }] : [];
    });
  }

  /**
   * The filed faces alike to any of the asked ones, the most alike first. By the cameras and the time of `filter`, the
   * time a little more widely than asked for: the event tells it exactly. Which event a face is of is read one by one,
   * as far as the caller goes: a resident's face is found thousands of times.
   */
  public async *alike(asked: AskedFace[], least: number, filter: IndexFilter = {}): AsyncGenerator<FaceMomentHit> {
    await this.read();
    const kinds = new Map<string, Float32Array[]>();
    for (const { model, vec } of asked) {
      const kind = kindOf(model, vec);
      kinds.set(kind, [...(kinds.get(kind) ?? []), normalize(vec)]);
    }
    const wide = { ...filter, fromMs: filter.fromMs === undefined ? undefined : filter.fromMs - EVENT_BEFORE_MS };
    let found: { index: VectorIndex; hit: IndexHit }[] = [];
    for (const [kind, vecs] of kinds) {
      const index = this.indexes.get(kind);
      if (!index) continue;
      const most = Math.min(ASKED_MOST, Math.max(ASKED_LEAST, Math.floor(ASKED_WORK / Math.max(1, index.count))));
      found = found.concat((await index.above(mostDifferent(vecs, most), least, wide)).map((hit) => ({ index, hit })));
    }
    found.sort((a, b) => b.hit.score - a.hit.score);
    const select = this.db.prepare('SELECT event_id, seg, attr FROM face_sightings WHERE rowid = ?');
    for (const { index, hit } of found) {
      // its event was deleted meanwhile, and the number may be another face's
      if (!index.has(hit.rowid)) continue;
      const row = select.get(hit.rowid) as { event_id: string; seg: number; attr: number } | undefined;
      // filed again since, under another number
      if (!row) index.remove(hit.rowid);
      else yield { eventId: row.event_id, seg: row.seg, attr: row.attr, cameraId: hit.cameraId, score: Math.round(hit.score * 1000) / 1000 };
    }
  }

  /** The most two people's faces are alike; nothing when no two of them are of one model. */
  public static between(a: AskedFace[], b: AskedFace[]): number | undefined {
    const scores = a.flatMap((x) => b.filter((y) => y.model === x.model && y.vec.length === x.vec.length).map((y) => dot(x.vec, y.vec)));
    return scores.length ? Math.max(...scores) : undefined;
  }

  /** Asked before the events are deleted: what forgets their faces, for when the deletion went through. */
  public dropping(eventIds: string[]): () => void {
    const select = this.indexes.size ? this.db.prepare('SELECT rowid AS id FROM face_sightings WHERE event_id = ?') : undefined;
    const rows = select ? eventIds.flatMap((id) => (select.all(id) as { id: number | bigint }[]).map((row) => Number(row.id))) : [];
    return () => {
      for (const index of this.indexes.values()) for (const row of rows) index.remove(row);
      // the table gives the numbers of its deleted last rows out again: the faces filed next are read from there
      const { top } = this.db.prepare('SELECT MAX(rowid) AS top FROM face_sightings').get() as { top: number | bigint | null };
      this.last = Math.min(this.last, Number(top ?? 0));
    };
  }
}
