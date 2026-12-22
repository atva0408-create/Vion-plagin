// Who was at a place of a camera's picture: the boxes the camera tracked while it recorded its events (event_trace)
// against the place a person marked. Nothing is decoded and no model runs, so a day is answered in a moment; what the
// detector does not know (a parcel, a phone) is not here, place.ts compares the look of the place for that.
// A visit is one object at the place without a break; a car that stands there through many events is one visit.

import type { Place } from './gone.js';

/** What a visit needs of a trace tick (the server's event-trace.ts TraceTick). */
export interface VisitTick {
  tMs?: unknown;
  world?: { id?: unknown; label?: unknown; state?: unknown; box?: unknown }[];
  attrs?: { type?: unknown; label?: unknown; parent?: unknown; weak?: unknown }[];
}

export interface PlaceVisit {
  eventId: string;
  /** person, vehicle, animal, or a module's own label */
  label: string;
  fromMs: number;
  toMs: number;
  /** the moment it covered the place most: the one to show */
  bestMs: number;
  /** where it was at that moment, as shares of the picture */
  box: Place;
  /** a recognized face, a number plate */
  name?: string;
  plate?: string;
  /** it stood still all the while: a parked car, someone asleep */
  still?: true;
  /** the event kept no track: the object was at the place some time of it, for how long is not known */
  rough?: true;
}

/** What the recorder answers (index.ts placeVisits), newest first. */
export interface PlaceVisits {
  visits: PlaceVisit[];
  /** the time looked through: all of it was, back to `fromMs` */
  fromMs: number;
  toMs: number;
  /** set when there is more before `fromMs` in the time asked: asked again with it as `beforeMs` */
  beforeMs?: number;
  /** events of the time looked through, and those of them that kept no track of their objects */
  events: number;
  untracked: number;
}

/** One the camera tracked at a moment and a place: their whole way through the event, not only the time at the place. */
export interface TrackThere {
  eventId: string;
  trackId: number;
  label: string;
  fromMs: number;
  toMs: number;
  /** where they were when first and last seen, and at the moment asked */
  first: Place;
  last: Place;
  atMs: number;
  box: Place;
  name?: string;
  plate?: string;
}

/** A visit while it is put together: the track it belongs to and the box it ended with. */
export interface RawVisit extends PlaceVisit {
  trackId?: number;
  firstBox: Place;
  lastBox: Place;
}

/** The part of the smaller of the two (the place, the object) the other has to cover: standing in front of a phone on
 * a table covers all of it, a person in a marked yard is all inside it, a sleeve at the edge is neither. */
const AT_PLACE = 0.2;
/** Away from the place no longer than this (a miss of the detector, a step aside): the same visit. */
const BREAK_MS = 15_000;
/** The same track in the next event: the camera's events end while someone sits still. */
const NEXT_EVENT_MS = 5 * 60_000;
/** The tracker lost the object and found it under another number, at the same spot. */
const RETRACKED_MS = 10_000;
const SAME_SPOT = 0.3;
/** Two looks at one parked car, hours apart. */
const PARKED_SPOT = 0.5;

const area = (box: Place) => box.width * box.height;

function common(a: Place, b: Place): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

function iou(a: Place, b: Place): number {
  const both = common(a, b);
  return both ? both / (area(a) + area(b) - both) : 0;
}

/** How much of the smaller of the two the other covers, 0 to 1. */
export function atPlace(box: Place, place: Place): number {
  const least = Math.min(area(box), area(place));
  return least > 0 ? common(box, place) / least : 0;
}

export function boxOf(value: unknown): Place | undefined {
  const parts = value as Record<string, unknown> | undefined;
  const list = Array.isArray(value) ? value : parts && typeof parts === 'object' ? [parts.x, parts.y, parts.width, parts.height] : [];
  const [x, y, width, height] = list as number[];
  return [x, y, width, height].every(Number.isFinite) && width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

/**
 * Whom a person marked: the one of the ticks near the moment whose box is most like the marked area. A box drawn by
 * hand is rarely the detector's, so half of the smaller of the two is enough; of a crowd the likest one.
 */
export function trackedThere(
  ticks: { eventId: string; tick: VisitTick }[],
  place: Place,
  atMs: number,
): { eventId: string; trackId: number; label: string; tickMs: number; box: Place } | undefined {
  let best: { eventId: string; trackId: number; label: string; tickMs: number; box: Place; worth: number } | undefined;
  for (const { eventId, tick } of ticks) {
    const tickMs = Math.round(Number(tick.tMs));
    if (!Number.isSafeInteger(tickMs)) continue;
    for (const object of Array.isArray(tick.world) ? tick.world : []) {
      const box = boxOf(object.box);
      if (!box || typeof object.id !== 'number' || !object.id || typeof object.label !== 'string' || !object.label) continue;
      if (atPlace(box, place) < 0.5) continue;
      // a person before what is behind them, the nearer tick of two as like
      const worth = iou(box, place) + (object.label === 'person' ? 0.2 : 0) - Math.abs(tickMs - atMs) / 60_000;
      if (!best || worth > best.worth) best = { eventId, trackId: object.id, label: object.label, tickMs, box, worth };
    }
  }
  if (!best) return undefined;
  const { worth: _worth, ...found } = best;
  return found;
}

/** The way of one track through the ticks of its event. */
export function wayThrough(eventId: string, ticks: Iterable<VisitTick>, trackId: number, atMs: number): TrackThere | undefined {
  let way: TrackThere | undefined;
  let name: string | undefined;
  let plate: string | undefined;
  for (const tick of ticks) {
    const at = Math.round(Number(tick.tMs));
    if (!Number.isSafeInteger(at)) continue;
    for (const attr of Array.isArray(tick.attrs) ? tick.attrs : []) {
      if (attr.weak || attr.parent !== trackId || typeof attr.label !== 'string' || !attr.label || attr.label === 'unknown') continue;
      if (attr.type === 'face') name = attr.label;
      else if (attr.type === 'plate') plate = attr.label;
    }
    const object = (Array.isArray(tick.world) ? tick.world : []).find((one) => one.id === trackId);
    const box = object && boxOf(object.box);
    if (!box || typeof object.label !== 'string') continue;
    way ??= { eventId, trackId, label: object.label, fromMs: at, toMs: at, first: box, last: box, atMs: at, box };
    way.toMs = at;
    way.last = box;
    if (Math.abs(at - atMs) < Math.abs(way.atMs - atMs)) Object.assign(way, { atMs: at, box });
  }
  return way && { ...way, ...(name ? { name } : {}), ...(plate ? { plate } : {}) };
}

interface Track {
  visit?: RawVisit & { best: number };
  name?: string;
  plate?: string;
}

/** The visits of one event, its ticks in time order; only those within the time asked. */
export function visitsOfTrace(eventId: string, ticks: Iterable<VisitTick>, place: Place, fromMs: number, toMs: number): RawVisit[] {
  const done: (RawVisit & { best: number; track: Track })[] = [];
  // by the number of the track; an object the camera's own detector reported has none (0) and goes by its label
  const tracks = new Map<string, Track>();
  const trackOf = (id: number, label = '') => {
    const key = id ? String(id) : `0:${label}`;
    let track = tracks.get(key);
    if (!track) tracks.set(key, (track = {}));
    return track;
  };
  for (const tick of ticks) {
    const at = Math.round(Number(tick.tMs));
    if (!Number.isSafeInteger(at)) continue;
    const names = Array.isArray(tick.attrs) ? tick.attrs : [];
    if (at >= fromMs && at <= toMs) {
      for (const object of Array.isArray(tick.world) ? tick.world : []) {
        const box = boxOf(object.box);
        const id = typeof object.id === 'number' ? object.id : 0;
        if (!box || typeof object.label !== 'string' || !object.label) continue;
        const covered = atPlace(box, place);
        if (covered < AT_PLACE) continue;
        const track = trackOf(id, object.label);
        const still = object.state === 'stationary';
        let visit = track.visit;
        if (!visit || at - visit.toMs > BREAK_MS) {
          visit = {
            eventId, label: object.label, trackId: id, fromMs: at, toMs: at, bestMs: at, box, firstBox: box, lastBox: box, best: 0,
            ...(still ? { still: true as const } : {}),
          };
          track.visit = visit;
          done.push(Object.assign(visit, { track }));
        }
        visit.toMs = at;
        visit.lastBox = box;
        if (!still) delete visit.still;
        // the clearest moment, not the first of equals: a person walking up covers a small place long before they reach it
        const worth = covered * Math.sqrt(area(box));
        if (worth > visit.best) Object.assign(visit, { best: worth, bestMs: at, box });
      }
    }
    // a face is often read before or after the person is at the place: it names the track, whenever it was
    for (const attr of names) {
      if (attr.weak || typeof attr.parent !== 'number' || !attr.parent || typeof attr.label !== 'string' || !attr.label || attr.label === 'unknown') continue;
      if (attr.type === 'face') trackOf(attr.parent).name = attr.label;
      else if (attr.type === 'plate') trackOf(attr.parent).plate = attr.label;
    }
  }
  return done.map(({ best: _best, track, ...visit }) => ({ ...visit, ...(track.name ? { name: track.name } : {}), ...(track.plate ? { plate: track.plate } : {}) }));
}

/** An event without a trace (cleared, or from before traces): the boxes its segments kept, one moment of each object. */
export function visitsOfSegments(
  eventId: string,
  segments: { firstSeen?: unknown; lastSeen?: unknown; thumbnailAt?: unknown; detections?: unknown }[],
  place: Place,
  fromMs: number,
  toMs: number,
): RawVisit[] {
  const out: RawVisit[] = [];
  for (const segment of segments) {
    const [first, last] = [Number(segment.firstSeen), Number(segment.lastSeen)];
    if (!Number.isFinite(first) || !Number.isFinite(last) || last < fromMs || first > toMs) continue;
    for (const detection of Array.isArray(segment.detections) ? (segment.detections as Record<string, unknown>[]) : []) {
      const box = boxOf(detection.box);
      if (!box || typeof detection.label !== 'string' || atPlace(box, place) < AT_PLACE) continue;
      const shown = Number(segment.thumbnailAt);
      const bestMs = Number.isFinite(shown) && shown >= first && shown <= last ? shown : first;
      out.push({ eventId, label: detection.label, fromMs: first, toMs: last, bestMs, box, firstBox: box, lastBox: box, rough: true });
    }
  }
  return out;
}

/** Whether a later visit goes on an earlier one. */
function goesOn(before: RawVisit, after: RawVisit): boolean {
  if (before.label !== after.label || before.rough || after.rough) return false;
  if (before.name && after.name && before.name !== after.name) return false;
  const pause = after.fromMs - before.toMs;
  if (before.still && after.still && iou(before.box, after.box) > PARKED_SPOT) return true;
  if (pause < 0 || iou(before.lastBox, after.firstBox) <= SAME_SPOT) return false;
  // the number alone does not do: the tracker counts from one again when the camera starts anew
  return pause <= (before.trackId && before.trackId === after.trackId && before.eventId !== after.eventId ? NEXT_EVENT_MS : RETRACKED_MS);
}

/** The visits of many events as the person sees them: joined where one goes on another, newest first. */
export function joinVisits(raw: RawVisit[]): RawVisit[] {
  const out: RawVisit[] = [];
  for (const next of [...raw].sort((a, b) => a.fromMs - b.fromMs || a.toMs - b.toMs)) {
    // the latest it can go on: a crowd at the place at once has as many open visits
    let index = out.length - 1;
    while (index >= 0 && !goesOn(out[index], next)) index--;
    if (index < 0) {
      out.push({ ...next });
      continue;
    }
    const visit = out[index];
    const larger = area(next.box) > area(visit.box);
    out[index] = {
      ...visit,
      ...(larger ? { eventId: next.eventId, bestMs: next.bestMs, box: next.box } : {}),
      ...(visit.trackId === next.trackId ? {} : { trackId: next.trackId }),
      ...((visit.name ?? next.name) ? { name: visit.name ?? next.name } : {}),
      ...((visit.plate ?? next.plate) ? { plate: visit.plate ?? next.plate } : {}),
      lastBox: next.lastBox,
      toMs: Math.max(visit.toMs, next.toMs),
    };
    if (!(visit.still && next.still)) delete out[index].still;
  }
  return out.sort((a, b) => b.fromMs - a.fromMs);
}

/** Without what only the putting together needs. */
export function publicVisit(visit: RawVisit): PlaceVisit {
  const { trackId: _trackId, firstBox: _firstBox, lastBox: _lastBox, ...rest } = visit;
  return rest;
}
