// People who look alike ("похожие люди"): the server's person re-ID vectors (one per person track of a segment,
// averaged over up to three tight crops) are filed here and never in the event JSON, and compared by cosine within a
// time window. Re-ID describes clothes and build, not who someone is: it finds the same person the same day.
// The vectors of a model are held by a compact index (vector-index.ts: signs only, 32 bytes a 256-d vector), which
// picks the candidates of the window and the cameras; the table scores them exactly. Reading every row of the window
// for each search took 3.5-6 s over 90 days of 400 000 vectors (spec/bench-vectors.ts).

import { loadIndexes, VectorIndex } from './vector-index.js';
import { dot, fromBlob, normalize, toBlob } from './vectors.js';

import type { DatabaseSync } from 'node:sqlite';
import type { IndexFilter, ScoreScale } from './vector-index.js';
import type { PersonRouteVisit, RecordedEvent } from './types.js';

/** What the server attaches to a segment when it ends (server/src/camera/decoder/nvr-sink.ts). */
export interface PersonEmbedding {
  trackId: number;
  embedding: number[];
  embeddingModel: string;
}

export interface PersonVector {
  trackId: number;
  model: string;
  vec: Float32Array;
}

export interface PersonHit {
  eventId: string;
  cameraId: string;
  seg: number;
  trackId: number;
  ts: number;
  /** raw cosine of the best query vector */
  score: number;
  /** reached by a route's hops: `score` is the least cosine of its links (index.ts routeHops) */
  hop?: true;
}

export interface PersonSearch {
  fromMs: number;
  toMs: number;
  cameraIds?: Set<string>;
  /** the moment the query came from: never a match of itself */
  exclude?: { eventId: string; seg: number };
  minScore: number;
  limit: number;
}

interface Row {
  event_id: string;
  seg: number;
  track_id: number;
  camera_id: string;
  ts: number;
  vec: Uint8Array;
}

/**
 * The finds sure enough to be the person asked for, and how many of them are asked with as well (searchLike). One picture
 * is one side of a person in one light: measured on 27 people of 10 cameras (MEVID, 2026-12-23), of the moments of the
 * same person on another camera one picture alone reached 32 % at a likeness of 0.4, with the sure finds 52 %, and 0.2 %
 * and 0.5 % of the other people came with them. By the cosines as they are 7 % of the strangers of a lift and a door of one
 * house were over it (2027-01-01), and the question turned into another person: it is a score read by what is usual there
 * (STRANGERS), over which 1 % of them are.
 */
const SURE = 0.45;
const SURE_MOST = 10;

/**
 * What one camera sees is alike whoever it is of: its light, its background, its angle. Of two strangers of the lift 16 %
 * were over 0.4, of a stranger of the lift and one of the door 4 %, so the list was full of strangers of the camera asked
 * from: 74 moments of 393 on average, 13 as it is now. The cosines are therefore read by what is usual
 * between the question and the people of that camera, and put on the scale the thresholds are measured on, where
 * strangers are `mean` with the spread `spread`. Measured on the recorder 2027-01-01 (people seen in the lift and at the
 * door within 45 s, strangers told by their faces): with 3 % of the strangers taken 20 % of them are found, 6 % before;
 * with 10 % 38 %, 16 % before.
 */
const STRANGERS = { mean: 0.2, spread: 0.085 };
/** What is usual is measured on the looks a camera holds, and counts as much as this many looks nobody measured. */
const USUAL_LOOKS = 20;
/** Fewer looks tell nothing of a camera: its cosines are read as they are. */
const LOOKS_LEAST = 10;
/**
 * One look: pictures this alike. Each counts once, however often seen: by all the pictures, who lives in a house and is
 * most of what its camera sees was the usual, and was hardly found (a simulation on Market-1501 with one person a third of
 * the camera's pictures: 7 % of their moments, 62 % with the looks).
 */
const ONE_LOOK = 0.6;
/** The vectors of a camera its looks are told from. */
const LOOKS_SAMPLE = 240;

/** The vectors a search scores exactly for each query vector, at least: every one of its window up to this many. */
const CANDIDATES = 2000;

/** The vectors of a segment as the server sends them: finite, non-empty, of a named model. */
export function personEmbeddings(segment: unknown): PersonEmbedding[] {
  const list = (segment as { personEmbeddings?: unknown } | undefined)?.personEmbeddings;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (p): p is PersonEmbedding =>
      !!p &&
      typeof p === 'object' &&
      Number.isInteger((p as PersonEmbedding).trackId) &&
      typeof (p as PersonEmbedding).embeddingModel === 'string' &&
      (p as PersonEmbedding).embeddingModel.length > 0 &&
      Array.isArray((p as PersonEmbedding).embedding) &&
      (p as PersonEmbedding).embedding.length > 0 &&
      (p as PersonEmbedding).embedding.every((v) => typeof v === 'number' && Number.isFinite(v)),
  );
}

/**
 * The route of a person: the moments that look like them in time order, one stay on a camera while its moments are less
 * than `gapMs` apart and no other camera saw them in between. The stay of the moment asked from shows that moment; the
 * others their best match, a moment alike to the asked one before a hop. Re-ID describes clothes and build: two people
 * dressed alike on one camera read as one stay.
 */
export function routeOf(origin: PersonHit, hits: PersonHit[], gapMs: number): PersonRouteVisit[] {
  const moments = [{ ...origin, origin: true }, ...hits.map((hit) => ({ ...hit, origin: false }))].sort((a, b) => a.ts - b.ts);
  const visits: PersonRouteVisit[] = [];
  const show = (visit: PersonRouteVisit, moment: (typeof moments)[number]) => {
    Object.assign(visit, { eventId: moment.eventId, segment: moment.seg, trackId: moment.trackId, score: moment.score });
    if (moment.origin) visit.origin = true;
    if (moment.hop && !moment.origin) visit.hop = true;
    else delete visit.hop;
  };
  for (const moment of moments) {
    const last = visits.at(-1);
    if (last?.cameraId === moment.cameraId && moment.ts - last.to <= gapMs) {
      last.to = Math.max(last.to, moment.ts);
      // the scores of hops and of matches are of different things: a match is shown before any hop
      const better = !!last.hop === !!moment.hop ? moment.score > last.score : !moment.hop;
      if (moment.origin || (!last.origin && better)) show(last, moment);
      continue;
    }
    const visit = { cameraId: moment.cameraId, from: moment.ts, to: moment.ts } as PersonRouteVisit;
    show(visit, moment);
    visits.push(visit);
  }
  return visits;
}

/** The looks among vectors: each joins the look it is most alike to, or begins one. */
export function looksAmong(vectors: Float32Array[]): Float32Array[] {
  const looks: { sum: Float32Array; unit: Float32Array }[] = [];
  for (const vec of vectors) {
    let best = -1;
    let at: (typeof looks)[number] | undefined;
    for (const look of looks) {
      const score = dot(look.unit, vec);
      if (score > best) [best, at] = [score, look];
    }
    if (!at || best < ONE_LOOK) {
      looks.push({ sum: Float32Array.from(vec), unit: normalize(vec) });
      continue;
    }
    for (let i = 0; i < vec.length; i++) at.sum[i] += vec[i];
    at.unit = normalize(at.sum);
  }
  return looks.map((look) => look.unit);
}

/** How the cosines of a question with the people of each camera are read (STRANGERS). */
export function usualScale(query: Float32Array, looks: Map<string, Float32Array[]>): ScoreScale {
  const scale: ScoreScale = new Map();
  for (const [cameraId, list] of looks) {
    if (list.length < LOOKS_LEAST) continue;
    const scores = list.map((look) => dot(query, look));
    const weight = scores.length + USUAL_LOOKS;
    const mean = (scores.reduce((sum, score) => sum + score, 0) + USUAL_LOOKS * STRANGERS.mean) / weight;
    const spread = Math.sqrt((scores.reduce((sum, score) => sum + (score - mean) ** 2, 0) + USUAL_LOOKS * STRANGERS.spread ** 2) / weight);
    const factor = STRANGERS.spread / spread;
    scale.set(cameraId, { factor, shift: STRANGERS.mean - mean * factor });
  }
  return scale;
}

export class PersonIndex {
  /** model → its vectors' index; read from the table in the background (warm), then kept in step */
  private indexes = new Map<string, VectorIndex>();
  /** model → the looks of its cameras, and of how many vectors they were told */
  private looks = new Map<string, { index: VectorIndex; count: number; cameras: Map<string, Float32Array[]> }>();
  private warming?: Promise<void>;
  private warmed = false;

  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS person_vectors (
        event_id TEXT NOT NULL,
        seg INTEGER NOT NULL,
        track_id INTEGER NOT NULL,
        camera_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        model TEXT NOT NULL,
        vec BLOB NOT NULL,
        PRIMARY KEY (event_id, seg, track_id)
      );
      CREATE INDEX IF NOT EXISTS person_vectors_model_ts ON person_vectors (model, ts);
    `);
  }

  /** Files the person vectors the event's segments carry (idempotent per segment and track). */
  public ingest(event: RecordedEvent): number {
    let added = 0;
    const insert = this.db.prepare('INSERT OR REPLACE INTO person_vectors (event_id, seg, track_id, camera_id, ts, model, vec) VALUES (?, ?, ?, ?, ?, ?, ?)');
    (event.segments ?? []).forEach((segment, seg) => {
      const ts = (segment as { firstSeen?: number }).firstSeen ?? event.startTime;
      for (const p of personEmbeddings(segment)) {
        const vec = normalize(p.embedding);
        const index = this.indexFor(p.embeddingModel, vec.length);
        // the row replaced gets a new rowid: the old one leaves the index of its own model (filed again by another)
        const old = this.rowidOf(event.id, seg, p.trackId);
        const { lastInsertRowid } = insert.run(event.id, seg, p.trackId, event.cameraId, ts, p.embeddingModel, toBlob(vec));
        if (old) this.indexes.get(old.model)?.remove(old.id);
        index?.add(Number(lastInsertRowid), vec, ts, event.cameraId);
        added++;
      }
    });
    return added;
  }

  /** The vectors of one moment: one person (`trackId`) or everyone in it. */
  public vectors(eventId: string, seg: number, trackId?: number): PersonVector[] {
    const rows = (trackId === undefined
      ? this.db.prepare('SELECT track_id, model, vec FROM person_vectors WHERE event_id = ? AND seg = ?').all(eventId, seg)
      : this.db.prepare('SELECT track_id, model, vec FROM person_vectors WHERE event_id = ? AND seg = ? AND track_id = ?').all(eventId, seg, trackId)) as unknown as {
      track_id: number;
      model: string;
      vec: Uint8Array;
    }[];
    return rows.map((r) => ({ trackId: r.track_id, model: r.model, vec: fromBlob(r.vec) }));
  }

  /**
   * The moments whose people look most like any query vector, best first; one hit per moment (its best person).
   * Vectors of another model are never compared. `usual`: the scores are read by what is usual on each camera.
   */
  public async search(queries: { model: string; vec: Float32Array }[], o: PersonSearch, usual = false): Promise<PersonHit[]> {
    await this.warm();
    const best = new Map<string, PersonHit>();
    const byModel = new Map<string, { vec: Float32Array; scale: ScoreScale }[]>();
    for (const q of queries) {
      const vec = normalize(q.vec);
      const scale: ScoreScale = usual ? usualScale(vec, await this.looksOf(q.model)) : new Map();
      byModel.set(q.model, [...(byModel.get(q.model) ?? []), { vec, scale }]);
    }
    const select = this.db.prepare('SELECT event_id, seg, track_id, camera_id, ts, vec FROM person_vectors WHERE rowid = ?');
    const inWindow = this.db.prepare('SELECT COUNT(*) AS n FROM person_vectors WHERE model = ? AND ts BETWEEN ? AND ?');
    const windowRows = this.db.prepare('SELECT event_id, seg, track_id, camera_id, ts, vec FROM person_vectors WHERE model = ? AND ts BETWEEN ? AND ?');
    const k = Math.max(CANDIDATES, o.limit * 4);
    for (const [model, vecs] of byModel) {
      const index = this.indexes.get(model);
      if (!index) continue;
      // a window of no more rows than the candidates (a route's stays and hops: minutes) is read whole by the time index
      // and scored exactly; the index scores every vector it holds, and a route asks ~80 windows: over the index they
      // held the recorder half a second on 400 000 vectors
      let rows: Iterable<Row>;
      if (Number((inWindow.get(model, o.fromMs, o.toMs) as { n: number }).n) <= k) {
        rows = (windowRows.all(model, o.fromMs, o.toMs) as unknown as Row[]).filter((row) => !o.cameraIds || o.cameraIds.has(row.camera_id));
      } else {
        const ids = new Set<number>();
        for (const q of vecs) for (const id of await index.candidates(q.vec, k, { fromMs: o.fromMs, toMs: o.toMs, cameraIds: o.cameraIds }, q.scale)) ids.add(id);
        rows = [...ids].map((id) => select.get(id) as Row | undefined).filter((row): row is Row => row !== undefined);
      }
      for (const row of rows) {
        if (o.exclude?.eventId === row.event_id && o.exclude.seg === row.seg) continue;
        const vec = fromBlob(row.vec);
        let score = -1;
        for (const q of vecs) {
          const { factor, shift } = q.scale.get(row.camera_id) ?? { factor: 1, shift: 0 };
          score = Math.max(score, dot(q.vec, vec) * factor + shift);
        }
        if (score < o.minScore) continue;
        const key = `${row.event_id}/${row.seg}`;
        const seen = best.get(key);
        if (!seen || score > seen.score)
          best.set(key, { eventId: row.event_id, cameraId: row.camera_id, seg: row.seg, trackId: row.track_id, ts: row.ts, score: Math.round(score * 1000) / 1000 });
      }
    }
    return [...best.values()].sort((a, b) => b.score - a.score || b.ts - a.ts).slice(0, Math.max(0, o.limit));
  }

  /**
   * The moments of the people who look like the asked ones, each asked for with what is surely them already: the finds
   * most alike anywhere in the time (whatever cameras are listed) show them from other sides and in other light. The
   * scores are read by what is usual on each camera (STRANGERS).
   */
  public async searchLike(queries: { model: string; vec: Float32Array; trackId?: number }[], o: PersonSearch): Promise<PersonHit[]> {
    // several people of one moment are asked for each by themselves: their mean looks like nobody
    const people = new Map<string, { model: string; vecs: Float32Array[] }>();
    for (const q of queries) {
      const key = `${q.model}/${q.trackId ?? ''}/${q.vec.length}`;
      const one = people.get(key) ?? { model: q.model, vecs: [] };
      one.vecs.push(normalize(q.vec));
      people.set(key, one);
    }
    const asked: { model: string; vec: Float32Array }[] = [];
    for (const { model, vecs } of people.values()) {
      const sum = new Float32Array(vecs[0].length);
      const add = (vec: Float32Array, weight: number) => vec.forEach((value, i) => (sum[i] += value * weight));
      for (const vec of vecs) add(vec, 1);
      const own = { model, vec: normalize(Float32Array.from(sum)) };
      for (const hit of await this.search([own], { ...o, cameraIds: undefined, minScore: SURE, limit: SURE_MOST }, true)) {
        const [found] = this.vectors(hit.eventId, hit.seg, hit.trackId);
        if (found?.model === model && found.vec.length === sum.length) add(normalize(found.vec), hit.score);
      }
      asked.push({ model, vec: normalize(sum) });
    }
    return this.search(asked, o, true);
  }

  /** The looks of each camera's people by a model, told again when a tenth more or less of them is filed. */
  private async looksOf(model: string): Promise<Map<string, Float32Array[]>> {
    const index = this.indexes.get(model);
    if (!index) return new Map();
    const held = this.looks.get(model);
    if (held?.index === index && Math.abs(index.count - held.count) <= held.count / 10) return held.cameras;
    const told = { index, count: index.count, cameras: new Map<string, Float32Array[]>() };
    for (const [cameraId, vectors] of index.sample(LOOKS_SAMPLE)) {
      told.cameras.set(cameraId, looksAmong(vectors));
      // some milliseconds of work a camera: the recorder goes on between them
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.looks.set(model, told);
    return told.cameras;
  }

  /** How many people are filed in a while, by camera; a camera not among them has nobody to find there. */
  public async countByCamera(filter: IndexFilter = {}): Promise<Map<string, number>> {
    await this.warm();
    const counts = new Map<string, number>();
    for (const index of this.indexes.values()) for (const [id, n] of index.countByCamera(filter)) counts.set(id, (counts.get(id) ?? 0) + n);
    return counts;
  }

  /**
   * Reads the vectors into their indexes in the background, once; the searches wait for it. A failed read is tried
   * again by the next search.
   */
  public warm(): Promise<void> {
    this.warming ??= loadIndexes(this.db, 'person_vectors', this.indexes).then(
      () => {
        this.warmed = true;
      },
      (error: unknown) => {
        this.warming = undefined;
        throw error;
      },
    );
    return this.warming;
  }

  /**
   * The index a new vector of a model goes to, made when the model has none yet — also while the vectors of the table
   * are still being read. It was left to the read then, which goes by rowid, and a table gives the rowid of a deleted
   * last row out again: a vector filed under a rowid the read was past, of a model the table did not have, was in no
   * index until a restart. A row the read meets again replaces itself in the index.
   */
  private indexFor(model: string, dim: number): VectorIndex {
    let index = this.indexes.get(model);
    if (!index) {
      index = new VectorIndex(dim);
      this.indexes.set(model, index);
    }
    return index;
  }

  /** The row of a person's vector in a segment, and the model it is of. */
  private rowidOf(eventId: string, seg: number, trackId: number): { id: number; model: string } | undefined {
    const row = this.db.prepare('SELECT rowid AS id, model FROM person_vectors WHERE event_id = ? AND seg = ? AND track_id = ?').get(eventId, seg, trackId) as
      { id: number | bigint; model: string } | undefined;
    return row ? { id: Number(row.id), model: row.model } : undefined;
  }

  /** The segments of an event with people to find, in order. */
  public segmentsOf(eventId: string): number[] {
    return (this.db.prepare('SELECT DISTINCT seg FROM person_vectors WHERE event_id = ? ORDER BY seg').all(eventId) as { seg: number }[]).map((r) => r.seg);
  }

  /** The cameras that filed people in a while: a camera that filed none cannot be on a route. */
  public camerasBetween(fromMs: number, toMs: number): string[] {
    return (this.db.prepare('SELECT DISTINCT camera_id FROM person_vectors WHERE ts BETWEEN ? AND ?').all(fromMs, toMs) as { camera_id: string }[]).map(
      (r) => r.camera_id,
    );
  }

  public hasModel(model: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM person_vectors WHERE model = ? LIMIT 1').get(model);
  }

  /** When the oldest searchable moment was: nothing before it can be found. */
  public oldest(): number | undefined {
    const row = this.db.prepare('SELECT MIN(ts) AS ts FROM person_vectors').get() as { ts: number | null } | undefined;
    return row?.ts ?? undefined;
  }

  public count(): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM person_vectors').get() as { n: number }).n);
  }

  public deleteEvents(ids: string[], afterCommit?: (() => void)[]): void {
    if (!ids.length) return;
    const del = this.db.prepare('DELETE FROM person_vectors WHERE event_id = ?');
    const rows = this.indexes.size ? this.db.prepare('SELECT rowid AS id, model FROM person_vectors WHERE event_id = ?') : undefined;
    for (const id of ids) {
      for (const row of (rows?.all(id) ?? []) as { id: number | bigint; model: string }[]) {
        const remove = () => this.indexes.get(row.model)?.remove(Number(row.id));
        if (afterCommit) afterCommit.push(remove);
        else remove();
      }
      del.run(id);
    }
  }

  /** The people of moments older than `ms` (the setting's days, favourites included): the events stay. */
  public deleteBefore(ms: number): number {
    for (const index of this.indexes.values()) index.removeBefore(ms);
    return Number(this.db.prepare('DELETE FROM person_vectors WHERE ts < ?').run(ms).changes);
  }

  public clear(): number {
    const removed = Number(this.db.prepare('DELETE FROM person_vectors').run().changes);
    // a read going on (the start's) goes on into the map it was given: a new one, read again by the next search. Cleared
    // under it, it read on from its last row while the rows filed after began at rowid 1, and they were never indexed
    this.indexes = new Map();
    this.warming = undefined;
    this.warmed = false;
    return removed;
  }
}
