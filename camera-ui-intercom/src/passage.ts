/**
 * Doors and gates as they move. A door opens for a moment and its lock falls back by itself; a gate, a barrier or a
 * garage door takes its time to open, stays open, and has to be closed by somebody. What VION may say of it ("open",
 * "closing") and what it may send depends on how it is wired:
 *
 * - with a contact, or a control that tells its state, the position is known;
 * - without one only VION's own command is known, for as long as the gate moves; after that the position is `unknown`
 *   and is said to be unknown;
 * - many gates have one button: the same pulse opens, stops and closes. Sent to an open gate it would close it, on a
 *   car if there is one, so such a gate needs a contact and gets no pulse from a rule while it is not known to be shut.
 *
 * All of it is decided here, without the sensors and the clock, so that it can be tested.
 */
import type { DoorKind, Panel, PanelDoor } from './types.js';

export type Position = 'closed' | 'opening' | 'open' | 'closing' | 'stopped' | 'unknown';
export type DoorCommand = 'open' | 'close' | 'stop';

/** What the hardware says of a door now; nothing known is an empty object. */
export interface DoorFacts {
  /** the contact: true while the door is not shut */
  contactOpen?: boolean;
  /** a garage or gate control tells its position itself */
  position?: Position;
  /** the gate's own safety sensor sees something in the way */
  obstructed?: boolean;
}

/** What is remembered of a door between its reports. */
export interface DoorMemory {
  command?: { kind: DoorCommand; at: number; logId?: number };
  /** the last report: open or shut; undefined before the first one */
  wasOpen?: boolean;
  openSince?: number;
  /** "left open" was said about this opening */
  leftOpenTold?: boolean;
  /** "did not close" was said about this command */
  notClosedTold?: boolean;
}

/** Why a door did not get its command; the interface has the words. `in_view`: the camera sees someone, ask again. */
export type DoorReason = 'moving' | 'no_state' | 'obstructed' | 'in_view';

const GATES: readonly DoorKind[] = ['gate', 'barrier', 'garage'];
export const DOOR_KINDS: readonly DoorKind[] = ['door', 'wicket', 'gate', 'barrier', 'garage'];

/** How long a gate moves from one end to the other, when nobody said. */
export const TRAVEL_SECONDS: Record<DoorKind, number> = { door: 0, wicket: 0, gate: 20, barrier: 6, garage: 20 };
/** A gate told to open stays on its contact for a moment: the lamp flashes, then it starts. */
const START_MS = 10_000;
/** The opening belongs to VION's command when the contact follows it within the time of the door and this. */
const OWN_MS = 15_000;
/** A gate still open this long after it should have closed did not close. */
export const CLOSE_GRACE_MS = 10_000;

export const kindOf = (door: Pick<PanelDoor, 'kind'>): DoorKind => door.kind ?? 'door';

/** A gate, a barrier, a garage door: it moves, stays open and is closed by somebody. */
export const isGate = (door: Pick<PanelDoor, 'kind'>): boolean => GATES.includes(kindOf(door));

/**
 * The contact that tells of this door. The panel's own (the only one before 0.4.0) is of its door; of a gate only when
 * the gate is all the panel has: the contact of the wicket beside it says nothing of the gate.
 */
export function contactOf(panel: Pick<Panel, 'doors' | 'contactSensorId'>, door: PanelDoor): string | undefined {
  return door.contactSensorId ?? (isGate(door) && panel.doors.length > 1 ? undefined : panel.contactSensorId);
}

/** A car wants the gate, not the wicket beside it; a panel with no gate keeps its order. */
export function doorsForCar(doors: PanelDoor[]): PanelDoor[] {
  const gates = doors.filter(isGate);
  return gates.length ? gates : doors;
}

export const travelMs = (door: Pick<PanelDoor, 'kind' | 'travelSeconds'>): number => (door.travelSeconds ?? TRAVEL_SECONDS[kindOf(door)]) * 1000;

/** One button for everything: the pulse that opens also stops and closes. */
export const oneButton = (door: Pick<PanelDoor, 'closing'>): boolean => door.closing === 'same';

/** VION can close it: a control with a state, a second output, or the one button. Otherwise it closes by itself. */
export function canClose(door: Pick<PanelDoor, 'kind' | 'via' | 'closing'>): boolean {
  return isGate(door) && (door.via.kind === 'garage' || door.closing === 'separate' || door.closing === 'same');
}

export const canStop = (door: Pick<PanelDoor, 'kind' | 'closing'>): boolean => isGate(door) && oneButton(door);

/** Open or shut, as far as the hardware tells. */
export function openNow(facts: DoorFacts): boolean | undefined {
  if (facts.position !== undefined && facts.position !== 'unknown') return facts.position !== 'closed';
  return facts.contactOpen;
}

export function positionOf(door: PanelDoor, facts: DoorFacts, memory: DoorMemory | undefined, now: number): Position {
  if (facts.position !== undefined) return facts.position;
  const command = memory?.command;
  const since = command ? now - command.at : Infinity;
  const moving = since < travelMs(door);
  if (facts.contactOpen === undefined) {
    if (!command || !moving || command.kind === 'stop') return 'unknown';
    return command.kind === 'open' ? 'opening' : 'closing';
  }
  if (!facts.contactOpen) return command?.kind === 'open' && moving && since < START_MS ? 'opening' : 'closed';
  if (command?.kind === 'stop') return 'stopped';
  if (command && moving) return command.kind === 'open' ? 'opening' : 'closing';
  return 'open';
}

export type Go = { go: true } | { go: false; already: true } | { go: false; already?: undefined; reason: DoorReason };

/**
 * Whether "open" is sent. A person looks at the picture and may press in doubt; a rule (a plate, a face, a code) does
 * not see, so with one button it waits for a gate known to be shut.
 */
export function mayGoOpen(door: PanelDoor, position: Position, byPerson: boolean): Go {
  if (!isGate(door)) return { go: true };
  // "open" sent again to an input that only opens does no harm, and a person may see that the first one was missed
  if (!oneButton(door)) return position === 'opening' && !byPerson ? { go: false, already: true } : { go: true };
  if (position === 'opening' || position === 'open') return { go: false, already: true };
  if (position === 'closing') return { go: false, reason: 'moving' };
  if (position !== 'closed' && !byPerson) return { go: false, reason: 'no_state' };
  return { go: true };
}

export function mayGoClose(door: PanelDoor, position: Position, facts: DoorFacts): Go {
  if (position === 'closed' || position === 'closing') return { go: false, already: true };
  if (facts.obstructed) return { go: false, reason: 'obstructed' };
  // one button: a pulse now would stop it half-way
  if (oneButton(door) && position === 'opening') return { go: false, reason: 'moving' };
  return { go: true };
}

export function mayGoStop(position: Position): Go {
  return position === 'opening' || position === 'closing' ? { go: true } : { go: false, already: true };
}

/** What a report of the hardware means for the log; changes the memory. */
export function report(door: PanelDoor, open: boolean | undefined, memory: DoorMemory, now: number): 'opened' | 'opened_outside' | 'closed' | undefined {
  if (open === undefined || open === memory.wasOpen) return undefined;
  const first = memory.wasOpen === undefined;
  memory.wasOpen = open;
  if (open) {
    memory.openSince = now;
    memory.leftOpenTold = false;
    // what it was before VION started is not known: nothing happened now
    if (first) return undefined;
    const own = memory.command?.kind === 'open' && now - memory.command.at < Math.max(travelMs(door), door.relockSeconds * 1000) + OWN_MS;
    return own ? 'opened' : 'opened_outside';
  }
  memory.openSince = undefined;
  // "open" may have gone out a moment ago, with the gate still on its contact
  if (first) return undefined;
  memory.command = undefined;
  return 'closed';
}

/** The gate was told to close and is still open after its time. */
export function didNotClose(door: PanelDoor, memory: DoorMemory, now: number): boolean {
  return memory.command?.kind === 'close' && memory.wasOpen === true && !memory.notClosedTold && now - memory.command.at > travelMs(door) + CLOSE_GRACE_MS;
}

/** Open longer than the owner allows. */
export function leftOpen(door: PanelDoor, memory: DoorMemory, now: number): boolean {
  return Boolean(door.leftOpenMinutes && memory.openSince !== undefined && !memory.leftOpenTold && now - memory.openSince >= door.leftOpenMinutes * 60_000);
}

// ---- cars at a gate ----

/** A car not seen for this long has gone: seen again, it has come again. */
export const CAR_GONE_MS = 60_000;
/** A gate that did not open for a car is tried again after this. */
export const CAR_RETRY_MS = 15_000;

export interface CarSeen {
  plate: string;
  at: number;
  /** false: the camera says the vehicles in the picture stand still */
  moving?: boolean;
  /** detection zones of the vehicle */
  zones?: string[];
}

export interface Car {
  last: number;
  /** it moved while it was seen: a car parked in the picture has not come */
  moved: boolean;
  /** it was where a car stops for the gate (or the gate has no such zone) */
  inZone: boolean;
  /** the gate opened for it, or the owners were told */
  done?: boolean;
  triedAt?: number;
}

/** One more sighting of a car. A car of the household standing in the picture comes once, however often it is read. */
export function carSeen(car: Car | undefined, seen: CarSeen, zone: string | undefined): Car {
  const same = car && seen.at - car.last < CAR_GONE_MS;
  const next: Car = same ? car : { last: seen.at, moved: false, inZone: false };
  next.last = seen.at;
  if (seen.moving !== false) next.moved = true;
  if (!zone || seen.zones?.includes(zone)) next.inZone = true;
  return next;
}

export const carCame = (car: Car, now: number): boolean => car.moved && car.inZone && !car.done && now - (car.triedAt ?? -Infinity) >= CAR_RETRY_MS;
