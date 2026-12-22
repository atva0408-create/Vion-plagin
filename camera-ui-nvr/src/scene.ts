// What the assistant model is shown of an event to describe it (describer.ts): which moments of the recording, whom of
// the people close up, and what the camera's own tracking tells of them. One small card of the event was all it had: a
// tube carried on the back was a rucksack in it, and a hall with people was the lift the camera is named after.
// Nothing is decoded here. i18n-skip-file: the facts below are read by the model, not shown in the interface.

import { boxOf } from './visits.js';

import type { Place } from './gone.js';
import type { RecordedEvent } from './types.js';
import type { VisitTick } from './visits.js';

/** One person (or car, animal, a module's own class) as the camera followed it through the event. */
interface Track {
  label: string;
  fromMs: number;
  toMs: number;
  first: Place;
  last: Place;
  best: { atMs: number; box: Place; worth: number };
  boxes: Map<number, Place>;
  still: boolean;
  name?: string;
  plate?: string;
}

export interface CloseUp {
  atMs: number;
  box: Place;
  /** what it is, for the caption: «человек 1» */
  who: string;
}

export interface ScenePlan {
  /** the moments of the whole picture, in time order; `main` is the one with the most to see */
  whole: number[];
  main: number;
  close: CloseUp[];
  facts: string[];
}

/** Whole pictures and people close up given at most. */
const WHOLE = 3;
const CLOSE = 3;
/** Two whole pictures nearer than this show the same. */
const APART_MS = 2_000;
/** People told of by the tracking: of a crowd the model tells what it sees. */
const TOLD = 5;
/** A track shorter than this is a flicker of the detector, when the event has better ones. */
const FLICKER_MS = 500;
/** One is taken from a whole picture that is there anyway when it is not much smaller in it than at its best. */
const GOOD_ENOUGH = 0.6;

const area = (box: Place) => box.width * box.height;
/** Cut by the edge of the picture: half a person. */
const cut = (box: Place) => box.x <= 0.01 || box.y <= 0.01 || box.x + box.width >= 0.99 || box.y + box.height >= 0.99;
const NOUNS: Record<string, string> = { person: 'человек', vehicle: 'транспорт', animal: 'животное' };
const noun = (label: string) => NOUNS[label] ?? label;
const NOT_THINGS = new Set(['', 'motion', 'audio', 'face', 'license_plate']);

/** The boxes an event without a trace kept: one moment of each segment. */
function ticksOfSegments(event: Pick<RecordedEvent, 'segments'>): VisitTick[] {
  return (event.segments ?? []).map((segment, index) => {
    const shown = Number(segment.thumbnailAt);
    const [first, last] = [Number(segment.firstSeen), Number(segment.lastSeen)];
    return {
      tMs: Number.isFinite(shown) && shown >= first && shown <= last ? shown : first,
      world: (segment.detections ?? []).map((detection, i) => ({ id: (index + 1) * 1000 + i, label: detection.label, box: detection.box })),
    };
  });
}

function tracksOf(ticks: VisitTick[]): Track[] {
  const tracks = new Map<number, Track>();
  const names = new Map<number, { name?: string; plate?: string }>();
  for (const tick of ticks) {
    const at = Math.round(Number(tick.tMs));
    if (!Number.isSafeInteger(at)) continue;
    for (const object of Array.isArray(tick.world) ? tick.world : []) {
      const box = boxOf(object.box);
      if (!box || typeof object.id !== 'number' || !object.id || typeof object.label !== 'string' || NOT_THINGS.has(object.label)) continue;
      let track = tracks.get(object.id);
      if (!track) {
        track = { label: object.label, fromMs: at, toMs: at, first: box, last: box, best: { atMs: at, box, worth: 0 }, boxes: new Map(), still: true };
        tracks.set(object.id, track);
      }
      track.toMs = at;
      track.last = box;
      track.boxes.set(at, box);
      if (object.state !== 'stationary') track.still = false;
      const worth = area(box) * (cut(box) ? 0.5 : 1);
      if (worth > track.best.worth) track.best = { atMs: at, box, worth };
    }
    for (const attr of Array.isArray(tick.attrs) ? tick.attrs : []) {
      if (attr.weak || typeof attr.parent !== 'number' || typeof attr.label !== 'string' || !attr.label || attr.label === 'unknown') continue;
      const known = names.get(attr.parent) ?? {};
      if (attr.type === 'face') known.name = attr.label;
      else if (attr.type === 'plate') known.plate = attr.label;
      names.set(attr.parent, known);
    }
  }
  for (const [id, known] of names) Object.assign(tracks.get(id) ?? {}, known);
  return [...tracks.values()];
}

const side = (box: Place) => {
  const cx = box.x + box.width / 2;
  return cx < 1 / 3 ? 'слева' : cx > 2 / 3 ? 'справа' : 'посередине';
};

/** Where one went, by the first and the last box: what a single picture does not show. */
function wayOf(track: Track): string {
  if (track.fromMs === track.toMs) return `${side(track.best.box)} в кадре`;
  const parts = [`в кадре ${Math.max(1, Math.round((track.toMs - track.fromMs) / 1000))} с`];
  const [from, to] = [side(track.first), side(track.last)];
  const moved = Math.hypot(
    track.last.x + track.last.width / 2 - track.first.x - track.first.width / 2,
    track.last.y + track.last.height / 2 - track.first.y - track.first.height / 2,
  );
  if (from !== to) parts.push(`сначала ${from}, в конце ${to}`);
  else parts.push(moved < 0.08 ? `${from}, почти на месте` : from);
  const grown = area(track.last) / area(track.first);
  if (grown > 2) parts.push('приблизился к камере');
  else if (grown < 0.5) parts.push('удалился от камеры');
  return parts.join(', ');
}

/**
 * What to show of an event. `ticks`: its trace (thinned is enough), empty when it kept none: the boxes of its segments
 * then, without anything on who went where. Undefined: nothing is known of what was where, the cards are all there is.
 */
export function planScene(event: Pick<RecordedEvent, 'segments' | 'startTime'>, ticks: VisitTick[]): ScenePlan | undefined {
  const traced = tracksOf(ticks);
  const all = traced.length ? traced : tracksOf(ticksOfSegments(event));
  if (!all.length) return undefined;
  const lasting = all.filter((track) => track.toMs - track.fromMs >= FLICKER_MS);
  const real = traced.length && lasting.length ? lasting : all;
  // a parked car is part of the place: it is told only when the event has nothing else
  const moving = real.filter((track) => track.label === 'person' || !track.still);
  const seen = moving.length ? moving : real;

  // the moment with the most people at once, of those the one they are largest at
  const moments = new Map<number, { people: number; size: number }>();
  for (const track of seen) {
    for (const [at, box] of track.boxes) {
      const moment = moments.get(at) ?? { people: 0, size: 0 };
      if (track.label === 'person') moment.people++;
      moment.size += Math.sqrt(area(box)) * (cut(box) ? 0.7 : 1);
      moments.set(at, moment);
    }
  }
  const fromMs = Math.min(...seen.map((track) => track.fromMs));
  const toMs = Math.max(...seen.map((track) => track.toMs));
  const most = Math.max(...[...moments.values()].map((moment) => moment.people));
  const largest = Math.max(...[...moments.values()].filter((moment) => moment.people === most).map((moment) => moment.size));
  // of those about as good the one in the middle: the beginning and the end are shown besides
  const middle = (fromMs + toMs) / 2;
  const [main] = [...moments]
    .filter(([, moment]) => moment.people === most && moment.size >= 0.9 * largest)
    .map(([at]) => at)
    .sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle) || a - b);
  // not the very edges: one is still half in the door there
  const inset = Math.min(1_000, (toMs - fromMs) / 10);
  const whole = [main];
  for (const at of [Math.round(fromMs + inset), Math.round(toMs - inset)]) {
    if (whole.length < WHOLE && whole.every((other) => Math.abs(other - at) >= APART_MS)) whole.push(at);
  }
  whole.sort((a, b) => a - b);

  // people first, the largest of them; a car or an animal when there is room
  const order = [...seen].sort((a, b) => Number(b.label === 'person') - Number(a.label === 'person') || b.best.worth - a.best.worth);
  const counts = new Map<string, number>();
  const people = order.filter((track) => track.label === 'person').length;
  const named = order.slice(0, Math.max(CLOSE, TOLD)).map((track) => {
    const n = (counts.get(track.label) ?? 0) + 1;
    counts.set(track.label, n);
    return { track, who: track.label === 'person' && people === 1 ? noun(track.label) : `${noun(track.label)} ${n}` };
  });
  const close = named.slice(0, CLOSE).map(({ track, who }): CloseUp => {
    const there = whole
      .map((at) => ({ at, box: track.boxes.get(at) }))
      .filter((moment): moment is { at: number; box: Place } => !!moment.box && !cut(moment.box) && area(moment.box) >= GOOD_ENOUGH * area(track.best.box))
      .sort((a, b) => area(b.box) - area(a.box))[0];
    return there ? { atMs: there.at, box: there.box, who } : { atMs: track.best.atMs, box: track.best.box, who };
  });

  const facts: string[] = [];
  if (most > 1) facts.push(`людей в кадре одновременно: ${most}`);
  for (const { track, who } of named.slice(0, TOLD)) {
    const known = [track.name ? `это ${track.name}` : '', track.plate ? `номер ${track.plate}` : ''].filter(Boolean);
    facts.push(`${who}: ${[...known, wayOf(track)].join(', ')}`);
  }
  return { whole, main, close, facts };
}
