/**
 * Whether someone stands at a panel, from its camera's analytics: the «rang and ran» check before the agent answers.
 *
 * A person detected now or a moment ago, any face (an unknown one too), or an event of the camera still going on
 * (motion, a person). A visitor at the panel's own camera stands close and still: an RV-3430 showed one face-on at
 * its button for minutes (2026-12-01) while its person detector found nobody and only the motion event went on, and
 * the agent hung up on a real visitor as «nobody there». Someone who pressed and ran ends that event when the
 * motion's timeout runs out, so the check still catches them.
 */
import type { PlateSeen } from './intercom.js';

export interface PanelSight {
  /** the object sensors of the camera report a person now */
  personNow: boolean;
  /** the last time the camera's events showed a person or a face */
  personAt?: number;
  /** events of the camera still going on */
  activeEvents: number;
  /** the camera has object detection at all: without it nothing can be said */
  canSee: boolean;
}

export function someoneAtPanel(sight: PanelSight, now: number, withinMs: number): boolean | undefined {
  if (sight.personNow) return true;
  if (sight.personAt !== undefined && now - sight.personAt < withinMs) return true;
  if (sight.activeEvents > 0) return true;
  return sight.canSee || sight.personAt !== undefined ? false : undefined;
}

/** Keeps the camera's events that still go on, after one of its messages. */
export function trackEvent(active: Set<string>, type: string, event: { id: string; state?: string }): void {
  if (type === 'end' || event.state === 'ended') active.delete(event.id);
  else active.add(event.id);
}

/** A segment shows someone: a person, or a face of any one (an unknown face too). */
export function segmentShowsSomeone(segment: { detections?: { label?: string }[]; attributes?: { type?: string }[] }): boolean {
  return (segment.detections ?? []).some((d) => d.label === 'person') || (segment.attributes ?? []).some((a) => a.type === 'face');
}

/** Labels of a car in an event: VION's own class and those of detectors that name them apart. */
const VEHICLES = new Set(['vehicle', 'car', 'truck', 'bus', 'motorcycle']);

interface SegmentSeen {
  detections?: { label?: string; moving?: boolean; zones?: string[] }[];
  attributes?: { type?: string; label?: string; confidence?: number; moving?: boolean; zones?: string[] }[];
  zones?: string[];
}

/**
 * The cars of a segment: whether one moves, and the plates read. Whose plate it is the server says of the plate's own
 * car (`moving`, `zones` of the attribute, after 2.6.89); an older one only of the cars together, and a camera that
 * reads plates itself may report no car at all: then nothing is known of how it moves.
 */
export function carsOf(segment: SegmentSeen): { moving: boolean; plates: PlateSeen[] } {
  const cars = (segment.detections ?? []).filter((d) => VEHICLES.has(d.label ?? ''));
  const moving = cars.length ? cars.some((d) => d.moving !== false) : undefined;
  const zones = cars.length ? [...new Set(cars.flatMap((d) => d.zones ?? []))] : segment.zones;
  const plates = (segment.attributes ?? [])
    .filter((a) => a.type === 'license_plate' && a.label)
    .map((a) => ({ plate: a.label!, score: a.confidence ?? 0, moving: a.moving ?? moving, zones: a.zones ?? zones }));
  return { moving: moving === true, plates };
}
