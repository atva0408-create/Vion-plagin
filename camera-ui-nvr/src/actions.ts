// The search by what happens («кто-то упал», «два человека дерутся»): short pieces of the recording of an event are seen
// by the VION Video service (deploy/video: V-JEPA and the adapter that puts motion into the space of words), a home
// machine with a video card. It answers one vector a piece; they are filed beside the vectors of the pictures
// (semantic.ts), so a phrase is compared with the whole archive without a look at the video again.
// Here: which pieces of an event are worth it and what of the picture to cut out, and the client of the service.

import { boxOf } from './visits.js';

import type { Place } from './gone.js';
import type { RecordedEvent } from './types.js';
import type { VisitTick } from './visits.js';

/** A stretch of the recording and the part of the picture where it happens. */
export interface ActionPiece {
  fromMs: number;
  toMs: number;
  box: Place;
  label: string;
}

/** What the service answers of itself. */
export interface ActionModel {
  model: string;
  /** raw cosine of a phrase and a piece: below it nothing alike, above it about sure */
  scoreBand: [number, number];
}

/** A piece is this long: an action of a second or two fills enough of it, and one of half a minute shows in several. */
const PIECE_MS = 4_000;
/** Pieces of one event at most: a decode each on the machine of the recorder. */
export const PIECES_MAX = 6;
/** An event is looked at a little before the detector noticed anybody and after it lost them. */
const AROUND_MS = 500;
/** Two whose boxes, this much larger on every side, meet are doing something together. */
const NEAR = 0.6;
/** Gone this far in a piece, in its own sizes, one has surely moved: more says no more. */
const FAR = 1.5;
const NOT_SEEN = new Set(['', 'motion', 'audio', 'face', 'license_plate']);
/** Whose doing a piece is about: a person's before that of a car driving past behind them. */
const WORTH: Record<string, number> = { person: 1, animal: 0.5, vehicle: 0.25 };

/** The picture of a service call: this many frames of a piece in a square sheet, each this many pixels a side (what its larger model reads). */
export const SHEET = { side: 4, frame: 288 } as const;

interface Seen {
  label: string;
  boxes: { atMs: number; box: Place }[];
}

const middle = (box: Place) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

function union(boxes: Place[]): Place {
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y,
  };
}

function meet(a: Place, b: Place): boolean {
  const reach = (box: Place) => ({ dx: box.width * NEAR, dy: box.height * NEAR });
  const [ra, rb] = [reach(a), reach(b)];
  return (
    a.x - ra.dx < b.x + b.width + rb.dx && b.x - rb.dx < a.x + a.width + ra.dx && a.y - ra.dy < b.y + b.height + rb.dy && b.y - rb.dy < a.y + a.height + ra.dy
  );
}

/** How much one moved in a piece, 0 to 1: gone, or changed its shape (bent, fell, sat down). */
function stir({ boxes }: Seen): number {
  if (boxes.length < 2) return 0;
  const [first] = boxes;
  const size = Math.max(first.box.width, first.box.height);
  let most = 0;
  for (const { box } of boxes) {
    const [a, b] = [middle(first.box), middle(box)];
    const shape = Math.abs(Math.log(box.height / box.width / (first.box.height / first.box.width)));
    most = Math.max(most, Math.hypot(b.x - a.x, b.y - a.y) / size, shape);
  }
  return Math.min(1, most / FAR);
}

/** The objects the camera followed, each with its boxes in time order. An event without a trace has those of its segments. */
function seenOf(event: Pick<RecordedEvent, 'segments'>, ticks: VisitTick[]): Seen[] {
  const objects = new Map<number, Seen>();
  const add = (id: number, label: string, atMs: number, box: Place) => {
    const seen = objects.get(id) ?? { label, boxes: [] };
    seen.boxes.push({ atMs, box });
    objects.set(id, seen);
  };
  for (const tick of ticks) {
    const atMs = Math.round(Number(tick.tMs));
    if (!Number.isSafeInteger(atMs)) continue;
    for (const object of Array.isArray(tick.world) ? tick.world : []) {
      const box = boxOf(object.box);
      if (box && typeof object.id === 'number' && object.id && typeof object.label === 'string' && !NOT_SEEN.has(object.label)) add(object.id, object.label, atMs, box);
    }
  }
  if (objects.size) return [...objects.values()];
  (event.segments ?? []).forEach((segment, s) => {
    (segment.detections ?? []).forEach((detection, d) => {
      const box = boxOf(detection.box);
      const label: unknown = detection.label;
      const [from, to] = [Number(segment.firstSeen), Number(segment.lastSeen)];
      if (!box || typeof label !== 'string' || NOT_SEEN.has(label) || !Number.isFinite(from) || !Number.isFinite(to)) return;
      const id = (s + 1) * 1000 + d;
      add(id, label, from, box);
      if (to > from) add(id, label, to, box);
    });
  });
  return [...objects.values()];
}

/**
 * Which pieces of an event to look at. Every stretch of the event is a piece of the one doing most in it, with those
 * beside them; of a long event the pieces where most goes on are taken, so one who stood for ten minutes does not
 * fill it with standing. Empty: nobody was followed, there is nothing to look at.
 */
export function planPieces(event: Pick<RecordedEvent, 'segments' | 'startTime' | 'endTime'>, ticks: VisitTick[]): ActionPiece[] {
  const objects = seenOf(event, ticks);
  if (!objects.length) return [];
  const times = objects.flatMap(({ boxes }) => [boxes[0].atMs, boxes[boxes.length - 1].atMs]);
  const from = Math.min(...times) - AROUND_MS;
  const to = Math.max(...times) + AROUND_MS;
  const count = Math.max(1, Math.round((to - from) / PIECE_MS));
  // a short event is one piece around its middle, never shorter than half of one: a second of video shows no action
  const step = (to - from) / count;
  const long = Math.min(PIECE_MS, Math.max(step, PIECE_MS / 2));

  const pieces: (ActionPiece & { worth: number })[] = [];
  for (let i = 0; i < count; i++) {
    const centre = from + (i + 0.5) * step;
    const [start, end] = [centre - long / 2, centre + long / 2];
    const here = objects.flatMap(({ label, boxes }) => {
      const within = boxes.filter(({ atMs }) => atMs >= start && atMs <= end);
      return within.length ? [{ label, boxes: within, moved: 0 }] : [];
    });
    for (const one of here) one.moved = stir(one);
    const worth = (one: (typeof here)[number]) => (WORTH[one.label] ?? 0.5) * (0.2 + one.moved);
    const [main] = [...here].sort((a, b) => worth(b) - worth(a) || b.boxes.length - a.boxes.length);
    if (!main) continue;
    const place = union(main.boxes.map(({ box }) => box));
    const beside = here.filter((one) => one !== main && meet(place, union(one.boxes.map(({ box }) => box))));
    // a parked car beside a person is what they are getting into; one passing behind makes the picture no wider
    const together = beside.filter((one) => one.label !== 'vehicle' || one.moved < 0.3);
    pieces.push({
      fromMs: Math.round(start),
      toMs: Math.round(end),
      box: union([place, ...together.flatMap((one) => one.boxes.map(({ box }) => box))]),
      label: main.label,
      worth: worth(main) + 0.3 * Math.min(2, together.filter((one) => one.label === 'person').length),
    });
  }
  return pieces
    .sort((a, b) => b.worth - a.worth || a.fromMs - b.fromMs)
    .slice(0, PIECES_MAX)
    .sort((a, b) => a.fromMs - b.fromMs)
    .map(({ worth: _worth, ...piece }) => piece);
}

/** A private or loopback address, or a name of the home network: what goes there does not leave the home (server care/models.ts). */
export function isHomeAddress(address: string): boolean {
  let name: string;
  try {
    name = new URL(address).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  if (name === 'localhost' || /\.(local|lan|home|internal)$/.test(name)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(name)) {
    const [a, b] = name.split('.').map(Number);
    return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  if (name.includes(':')) return name === '::1' || /^(fc|fd|fe80)/.test(name);
  return !name.includes('.');
}

/** The address as the person wrote it, brought to one form; undefined when it is no address of a web service. */
export function serviceAddress(value: unknown): string | undefined {
  const written = typeof value === 'string' ? value.trim() : '';
  if (!written) return undefined;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(written) ? written : `http://${written}`);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return undefined;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return undefined;
  }
}

const ANSWER_MAX_BYTES = 4 * 1024 * 1024;
const STATUS_TIMEOUT_MS = 10_000;
/** A search waits for it: without the answer it goes on by the pictures and descriptions alone. */
const TEXT_TIMEOUT_MS = 6_000;
const PIECES_TIMEOUT_MS = 60_000;

/** Why the service did not answer, for the settings page and the log: `denied` a wrong key, `busy` its queue is full. */
export class ActionServiceError extends Error {
  constructor(
    public readonly reason: 'unreachable' | 'denied' | 'busy' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

export interface ActionStatus extends ActionModel {
  cards: string[];
  ready: boolean;
}

/** What went wrong at the service is shown to an administrator: a line of it, no more. */
const PROBLEM_MAX = 200;

/** The client of the VION Video service. What it answers is checked: a vector goes into the index of the whole archive. */
export class ActionService {
  constructor(
    public readonly address: string,
    private readonly key: string,
    private readonly request: typeof fetch = fetch,
  ) {}

  /** Throws when the service could not load its models: `busy` would say that waiting helps. */
  public async status(): Promise<ActionStatus> {
    const answer = await this.call('GET', '/v1/status', undefined, STATUS_TIMEOUT_MS);
    if (answer.ready !== true && typeof answer.problem === 'string' && answer.problem)
      throw new ActionServiceError('failed', answer.problem.replace(/\s+/g, ' ').slice(0, PROBLEM_MAX));
    const cards = Array.isArray(answer.cards) ? answer.cards.filter((card): card is string => typeof card === 'string') : [];
    return { ...modelOf(answer), cards, ready: answer.ready === true };
  }

  /** The vector of a phrase; `language`: the platform's, the phrase may be in it. */
  public async phrase(text: string, language?: string): Promise<ActionModel & { embedding: number[] }> {
    const answer = await this.call('POST', '/v1/text', { text, ...(language ? { language } : {}) }, TEXT_TIMEOUT_MS);
    return { ...modelOf(answer), embedding: vectorOf(answer.embedding) };
  }

  /** One vector a sheet of frames (JPEG, SHEET), in the same order; undefined where the service could not read one. */
  public async pieces(sheets: Uint8Array[]): Promise<{ model: string; vectors: (number[] | undefined)[] }> {
    const answer = await this.call('POST', '/v1/pieces', { sheets: sheets.map((sheet) => Buffer.from(sheet).toString('base64')) }, PIECES_TIMEOUT_MS);
    const vectors = Array.isArray(answer.vectors) ? answer.vectors : [];
    if (vectors.length !== sheets.length) throw new ActionServiceError('failed', `${vectors.length} vectors for ${sheets.length} pieces`);
    return { model: modelOf(answer).model, vectors: vectors.map((vector) => (vector === null ? undefined : vectorOf(vector))) };
  }

  private async call(method: 'GET' | 'POST', path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown>> {
    let response: Response;
    let text: string;
    try {
      response = await this.request(`${this.address}${path}`, {
        method,
        // a service that sends elsewhere would get the key and the pictures there
        redirect: 'error',
        headers: { ...(this.key ? { authorization: `Bearer ${this.key}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      throw new ActionServiceError('unreachable', (error as Error).name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000} s` : (error as Error).message);
    }
    if (response.status === 401 || response.status === 403) throw new ActionServiceError('denied', 'the key is not accepted');
    if (response.status === 429 || response.status === 503) throw new ActionServiceError('busy', 'the service is busy or still loading its models');
    if (!response.ok) throw new ActionServiceError('failed', `HTTP ${response.status}`);
    if (text.length > ANSWER_MAX_BYTES) throw new ActionServiceError('failed', 'an answer too long');
    try {
      const answer: unknown = JSON.parse(text);
      if (answer && typeof answer === 'object' && !Array.isArray(answer)) return answer as Record<string, unknown>;
    } catch {
      // said below: another service of the machine answers on this address
    }
    throw new ActionServiceError('failed', 'this is not the VION Video service');
  }
}

function modelOf(answer: Record<string, unknown>): ActionModel {
  const { model, scoreBand } = answer;
  const band = Array.isArray(scoreBand) ? scoreBand.map(Number) : [];
  // the name parts the vectors of the archive by their maker: without the prefix it could be taken for a model of pictures
  if (typeof model !== 'string' || !/^vion-video[\w.-]{1,60}$/.test(model)) throw new ActionServiceError('failed', 'this is not the VION Video service');
  if (band.length !== 2 || !band.every(Number.isFinite) || band[0] >= band[1]) throw new ActionServiceError('failed', 'the service names no band of its scores');
  return { model, scoreBand: [band[0], band[1]] };
}

function vectorOf(value: unknown): number[] {
  if (!Array.isArray(value) || value.length < 64 || value.length > 4096 || !value.every((v) => typeof v === 'number' && Number.isFinite(v)))
    throw new ActionServiceError('failed', 'the service answered no vector');
  if (!value.some((v) => v !== 0)) throw new ActionServiceError('failed', 'the service answered an empty vector');
  return value as number[];
}
