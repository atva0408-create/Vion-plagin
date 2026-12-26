// What the assistant model is shown of an event to describe it (describer.ts): which moments of the recording, whom of
// the people close up, and what the camera's own tracking tells of them. One small card of the event was all it had: a
// tube carried on the back was a rucksack in it, and a hall with people was the lift the camera is named after.
// Whom to show is told by who went somewhere, not by who is largest: on the recordings of a waiting room (MEVA, 8 clips,
// 2026-12-23) the largest were always those sitting by the camera, and the one who took the bag was shown to nobody.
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
  /** how far it went, in its own sizes: one sitting has about none, a parked car too */
  went: number;
  /** came after the beginning and was gone before the end */
  passed: boolean;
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
  label: string;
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
/** Gone this far in its own sizes one has walked (driven): of the clips those sitting had 0.35 at most, walkers 0.55 up. */
const WENT = 0.45;
/** Nearer the beginning or the end of the event than this one neither came nor left: the detector takes its time. */
const EDGE_MS = 1_500;
/** With more people than this at once the tracking changes their numbers too often to say who left where. */
const CROWD = 3;
/** The box of one at a car: this share of it lies in the car's. */
const AT_CAR = 0.3;
const ASPECT = 16 / 9;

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
        const best = { atMs: at, box, worth: 0 };
        track = { label: object.label, fromMs: at, toMs: at, first: box, last: box, went: 0, passed: false, best, boxes: new Map(), still: true };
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
  const all = [...tracks.values()];
  const [fromMs, toMs] = [Math.min(...all.map((track) => track.fromMs)), Math.max(...all.map((track) => track.toMs))];
  for (const track of all) {
    track.went = wentOf([...track.boxes.values()]);
    track.passed = track.fromMs - fromMs > EDGE_MS && toMs - track.toMs > EDGE_MS && track.toMs - track.fromMs >= 2 * FLICKER_MS;
  }
  return all;
}

/** How many of them there were at one moment at most. */
function atOnce(tracks: Track[]): number {
  const moments = new Map<number, number>();
  for (const track of tracks) for (const at of track.boxes.keys()) moments.set(at, (moments.get(at) ?? 0) + 1);
  return Math.max(0, ...moments.values());
}

/** Along one side of the picture: the ends move together when the whole of it goes, an end the frame cuts tells nothing. */
function along(from: [number, number], to: [number, number]): number {
  const ends: number[] = [];
  if (from[0] > 0.01 && to[0] > 0.01) ends.push(to[0] - from[0]);
  if (from[1] < 0.99 && to[1] < 0.99) ends.push(to[1] - from[1]);
  if (!ends.length || (ends.length === 2 && ends[0] * ends[1] < 0)) return 0;
  return ends.length === 2 && Math.abs(ends[1]) < Math.abs(ends[0]) ? ends[1] : ends[0];
}

/**
 * How far one went from where it was first, in its own sizes. By the ends of the box, not by its middle: legs hidden by a
 * bench and two parked cars taken for one move the middle, and nobody went anywhere.
 */
function wentOf(boxes: Place[]): number {
  const middle = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const size = Math.max(middle(boxes.map((box) => box.height)), middle(boxes.map((box) => box.width)) * ASPECT);
  const across = (box: Place): [number, number] => [box.x, box.x + box.width];
  const down = (box: Place): [number, number] => [box.y, box.y + box.height];
  const [first] = boxes;
  const far = boxes
    .map((box) => Math.hypot(along(across(first), across(box)) * ASPECT, along(down(first), down(box))))
    .sort((a, b) => a - b);
  // but for the farthest twentieth: a single box of the detector that jumped
  return far[far.length - 1 - Math.floor(far.length / 20)] / size;
}

const side = (box: Place) => {
  const cx = box.x + box.width / 2;
  return cx < 1 / 3 ? 'слева' : cx > 2 / 3 ? 'справа' : 'посередине';
};

/** Where one was last seen at the frame's end; undefined: not at an end. */
const endOf = (box: Place) => (box.x <= 0.01 ? 'слева' : box.x + box.width >= 0.99 ? 'справа' : box.y + box.height >= 0.99 ? 'снизу' : undefined);

/** The car (another one of `others`) somebody's box lies in at the end. */
const carAt = (track: Track, others: Track[]) =>
  others.find((car) => {
    if (car.label !== 'vehicle' || car === track) return false;
    const [a, b] = [track.last, car.first];
    const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return width > 0 && height > 0 && width * height >= AT_CAR * area(a);
  });

/**
 * Where one went: what a single picture does not show. `toMs`: the end of what was tracked at all; `crowd`: too many
 * people to believe that one who is no longer tracked has left.
 */
function wayOf(track: Track, toMs: number, others: Track[], crowd: boolean): string {
  if (track.fromMs === track.toMs) return `${side(track.best.box)} в кадре`;
  // no seconds here: a small model read «в кадре 13 с» as thirteen people
  const parts: string[] = [];
  const went = track.went >= WENT;
  const [from, to] = [side(track.first), side(track.last)];
  if (!went) parts.push(`${to}, почти на месте`);
  else parts.push(from !== to ? `сначала ${from}, в конце ${to}` : from);
  // by the boxes the frame does not cut: half a car leaving by the side is not farther away
  const uncut = [...track.boxes.values()].filter((box) => !cut(box));
  if (went && uncut.length > 1) {
    const grown = uncut[uncut.length - 1].height / uncut[0].height;
    if (grown > 1.4) parts.push('приблизился к камере');
    else if (grown < 0.7) parts.push('удалился от камеры');
  }
  if ((went || track.passed) && !crowd && toMs - track.toMs > EDGE_MS) {
    const end = endOf(track.last);
    const car = end ? undefined : carAt(track, others);
    if (end) parts.push(`потом его в кадре нет, последний раз у края ${end}`);
    else parts.push(car ? 'потом его не видно, последний раз у машины' : 'потом его не видно');
  }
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
  // who did something: went somewhere, or came and was gone. Those who only sat there are told after them
  const acted = (track: Track) => track.went >= WENT || (track.passed && track.label === 'person');
  // a parked car is part of the place: it is told when somebody got to it at the end, or the event has nothing else
  const moving = real.filter((track) => track.label === 'person' || (track.label === 'vehicle' ? track.went >= WENT : !track.still));
  const reached = new Set(moving.flatMap((track) => (track.label === 'person' && track.went >= WENT ? (carAt(track, real) ?? []) : [])));
  const seen = moving.length ? [...moving, ...[...reached].filter((car) => !moving.includes(car))] : real;
  const crew = seen.filter(acted);
  const shown = crew.length ? crew : seen;

  // the moment with the most of them at once, of those the one they are largest at
  const moments = new Map<number, { people: number; size: number }>();
  for (const track of shown) {
    for (const [at, box] of track.boxes) {
      const moment = moments.get(at) ?? { people: 0, size: 0 };
      if (track.label === 'person') moment.people++;
      moment.size += Math.sqrt(area(box)) * (cut(box) ? 0.7 : 1);
      moments.set(at, moment);
    }
  }
  const fromMs = Math.min(...shown.map((track) => track.fromMs));
  const toMs = Math.max(...shown.map((track) => track.toMs));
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

  // those who did something first, the farther and the larger the sooner; then the other people, then the rest
  const rank = (track: Track) => (acted(track) ? 0 : 2) + (track.label === 'person' ? 0 : 1);
  const deed = (track: Track) => (acted(track) ? Math.max(track.went, track.passed ? 1 : 0) * Math.sqrt(area(track.best.box)) : track.best.worth);
  const order = [...seen].sort((a, b) => rank(a) - rank(b) || deed(b) - deed(a));
  const counts = new Map<string, number>();
  const people = order.filter((track) => track.label === 'person').length;
  const names = new Map<Track, string>();
  for (const track of order) {
    const n = (counts.get(track.label) ?? 0) + 1;
    counts.set(track.label, n);
    names.set(track, track.label === 'person' && people === 1 ? noun(track.label) : `${noun(track.label)} ${n}`);
  }
  const together = atOnce(real.filter((track) => track.label === 'person'));
  const endMs = traced.length ? Math.round(Number(ticks[ticks.length - 1].tMs)) || 0 : 0;
  const named = order.slice(0, Math.max(CLOSE, TOLD)).map((track) => ({ track, who: names.get(track)!, way: wayOf(track, endMs, order, together > CROWD) }));
  const close = named.slice(0, CLOSE).map(({ track, who }): CloseUp => {
    const there = whole
      .map((at) => ({ at, box: track.boxes.get(at) }))
      .filter((moment): moment is { at: number; box: Place } => !!moment.box && !cut(moment.box) && area(moment.box) >= GOOD_ENOUGH * area(track.best.box))
      .sort((a, b) => area(b.box) - area(a.box))[0];
    const { atMs, box } = there ? { atMs: there.at, box: there.box } : track.best;
    return { atMs, box, who, label: track.label };
  });

  const facts: string[] = [];
  if (together > 1) facts.push(`людей в кадре одновременно: ${together}`);
  for (const { track, who, way } of named.slice(0, TOLD)) {
    const known = [track.name ? `это ${track.name}` : '', track.plate ? `номер ${track.plate}` : ''].filter(Boolean);
    facts.push(`${who}: ${[...known, way].join(', ')}`);
  }
  return { whole, main, close, facts };
}
