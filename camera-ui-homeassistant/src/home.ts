// The home as the «VION Home» page of VION shows it: the devices and sensors of VION Home (or a plain Home Assistant)
// by room, what each can do, and the commands. Who sees and switches what is decided here, by the user of the session
// the server passes as `actor` (server/src/api/routes/vionHome.routes.ts): an admin everything; anybody else only what
// an admin has given them, nothing by default. Locks, gates, sirens and the alarm are a right of their own.

import type { HaPanel, HaRegistryEntry, HaState } from './types.js';

export type HomeErrorCode = 'forbidden' | 'not_found' | 'invalid' | 'unavailable';

/** The code stands first in the message: over the RPC only the message arrives, the server makes the status of it. */
export class HomeError extends Error {
  constructor(
    readonly code: HomeErrorCode,
    text: string,
  ) {
    super(`${code}: ${text}`);
  }
}

export interface HomeActor {
  userId: string;
  role: 'user' | 'admin' | 'master';
  name: string;
}

export type HomeKind = 'light' | 'switch' | 'cover' | 'lock' | 'climate' | 'media' | 'alarm' | 'siren' | 'fan' | 'vacuum' | 'run' | 'sensor' | 'person';

export interface HomeDevice {
  id: string;
  name: string;
  kind: HomeKind;
  /** the area of Home Assistant; none: the device stands in no room */
  room?: string;
  /** the state as Home Assistant words it: on, open, playing, heat, 21.4 */
  state: string;
  available: boolean;
  /** on, open, unlocked, playing: what the page draws as active */
  active: boolean;
  deviceClass?: string;
  unit?: string;
  /** percent: the brightness of a light, the position of a cover, the volume of a player, the speed of a fan */
  level?: number;
  /** a climate: the measured temperature and the wanted one with its limits */
  current?: number;
  target?: number;
  min?: number;
  max?: number;
  step?: number;
  mode?: string;
  modes?: string[];
  /** what a player plays */
  title?: string;
  /** a lock, a gate, a siren, the alarm: asked once more on the page and given to users apart */
  guarded: boolean;
  /** the actions this user may do now; empty: seen only */
  can: HomeAction[];
  /** the alarm or the lock wants its code: it is entered in VION Home */
  needsCode?: boolean;
}

export const HOME_ACTIONS = [
  'on',
  'off',
  'level',
  'open',
  'close',
  'stop',
  'lock',
  'unlock',
  'target',
  'mode',
  'play',
  'pause',
  'next',
  'previous',
  'arm_home',
  'arm_away',
  'arm_night',
  'disarm',
  'start',
  'dock',
  'run',
] as const;
export type HomeAction = (typeof HOME_ACTIONS)[number];

/** What an admin gives a user who is not one. */
export interface HomeGrant {
  /** every room and device, the ones added later too */
  all: boolean;
  rooms: string[];
  devices: string[];
  /** may switch what they see; without it they only see */
  control: boolean;
  /** locks, gates, sirens and the alarm too */
  guarded: boolean;
  /** may open the home itself, its own pages; what they do there is up to the account they sign in with */
  page: boolean;
}

export const NO_GRANT: HomeGrant = { all: false, rooms: [], devices: [], control: false, guarded: false, page: false };
const LIST_MAX = 500;

export function asHomeActor(value: unknown): HomeActor {
  const a = (value ?? {}) as Record<string, unknown>;
  if (typeof a.userId !== 'string' || !a.userId || !['user', 'admin', 'master'].includes(a.role as string)) throw new HomeError('forbidden', 'no user');
  return { userId: a.userId, role: a.role as HomeActor['role'], name: typeof a.name === 'string' ? a.name.slice(0, 64) : '' };
}

export const isAdmin = (actor: HomeActor): boolean => actor.role === 'admin' || actor.role === 'master';

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 255))].slice(0, LIST_MAX) : [];

/** A grant as it is kept; anything missing or of another type gives nothing. */
export function asGrant(value: unknown): HomeGrant {
  const g = (value ?? {}) as Record<string, unknown>;
  const control = g.control === true;
  return { all: g.all === true, rooms: strings(g.rooms), devices: strings(g.devices), control, guarded: control && g.guarded === true, page: g.page === true };
}

export const mayOpenPage = (actor: HomeActor, grant: HomeGrant): boolean => isAdmin(actor) || grant.page;

/** A page of the home itself, for a window of VION. */
export interface HomePage {
  /** the first part of its address */
  path: string;
  /** as it was named in the home; the ones every home has go by their kind */
  title?: string;
  kind: string;
}

/** What every home has and a window is of use for; its settings and tools stay in its own menu. */
const PAGES = new Set(
  ['lovelace', 'home', 'light', 'climate', 'security', 'energy', 'logbook', 'history', 'map', 'calendar', 'todo', 'media-browser', 'custom', 'iframe'],
);
const PAGES_MAX = 60;

const isKey = ({ component_name, url_path }: HaPanel, title: string): boolean => [component_name, url_path].includes(title.replaceAll('_', '-'));

/** The pages of the menu of the home, the dashboards first; nothing that only its administrators may open. */
export function pagesOf(panels: Record<string, HaPanel>): HomePage[] {
  return Object.values(panels)
    .filter((panel) => PAGES.has(panel.component_name) && !panel.require_admin && /^[a-z0-9_-]{1,64}$/i.test(panel.url_path))
    .map((panel) => ({
      path: panel.url_path,
      kind: panel.component_name,
      // a page every home has carries the key of its name (media_browser), one a person made carries the name
      ...(panel.title && !isKey(panel, panel.title) ? { title: panel.title.slice(0, 100) } : {}),
    }))
    .sort((a, b) => Number(b.kind === 'lovelace') - Number(a.kind === 'lovelace'))
    .slice(0, PAGES_MAX);
}

/** Sensors worth a tile; a phone's own diagnostics, uptimes and counters are left in Home Assistant. */
const SENSOR_CLASSES = new Set([
  'temperature',
  'humidity',
  'carbon_dioxide',
  'pm25',
  'pm10',
  'volatile_organic_compounds',
  'aqi',
  'illuminance',
  'atmospheric_pressure',
  'pressure',
  'moisture',
  'power',
  'energy',
  'gas',
  'water',
  'monetary',
]);
const BINARY_CLASSES = new Set([
  'motion',
  'moving',
  'occupancy',
  'presence',
  'door',
  'window',
  'opening',
  'garage_door',
  'lock',
  'smoke',
  'gas',
  'carbon_monoxide',
  'moisture',
  'problem',
  'safety',
  'tamper',
  'vibration',
  'sound',
  'heat',
  'cold',
  'power',
]);
const RUNNABLE = new Set(['scene', 'script', 'automation', 'button']);
const GUARDED_COVERS = new Set(['garage', 'gate', 'door']);

const KIND_OF: Record<string, HomeKind> = {
  light: 'light',
  switch: 'switch',
  input_boolean: 'switch',
  cover: 'cover',
  lock: 'lock',
  climate: 'climate',
  media_player: 'media',
  alarm_control_panel: 'alarm',
  siren: 'siren',
  fan: 'fan',
  vacuum: 'vacuum',
  person: 'person',
};

const number = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const percent = (value: number): number => Math.max(0, Math.min(100, Math.round(value)));
const domainOf = (id: string): string => id.split('.')[0];

export function kindOf(state: HaState): HomeKind | undefined {
  const domain = domainOf(state.entity_id);
  if (Object.hasOwn(KIND_OF, domain)) return KIND_OF[domain];
  if (RUNNABLE.has(domain)) return 'run';
  const deviceClass = state.attributes.device_class ?? '';
  if (domain === 'sensor') return SENSOR_CLASSES.has(deviceClass) ? 'sensor' : undefined;
  if (domain === 'binary_sensor') return BINARY_CLASSES.has(deviceClass) ? 'sensor' : undefined;
  return undefined;
}

/** Hidden, switched off or a setting of a device («the speed of the effect», «signal»): not shown at home. */
export function isInternal(entry: Pick<HaRegistryEntry, 'hidden_by' | 'disabled_by' | 'entity_category'> | undefined): boolean {
  return [entry?.hidden_by, entry?.disabled_by, entry?.entity_category].some(Boolean);
}

const ACTIVE = new Set(['on', 'open', 'opening', 'unlocked', 'unlocking', 'playing', 'buffering', 'cleaning', 'triggered', 'home', 'pending', 'arming']);

const offered = (...actions: [boolean, HomeAction][]): HomeAction[] => actions.filter(([able]) => able).map(([, action]) => action);

/** Every action the device itself can do now, before anybody's rights. */
function abilities(state: HaState, kind: HomeKind): { can: HomeAction[]; needsCode?: boolean } {
  const a = state.attributes;
  const features = number(a.supported_features) ?? 0;
  const has = (bit: number) => (features & bit) !== 0;
  switch (kind) {
    case 'light': {
      const modes = Array.isArray(a.supported_color_modes) ? a.supported_color_modes : [];
      return { can: offered([true, 'on'], [true, 'off'], [modes.some((mode) => mode !== 'onoff' && mode !== 'unknown'), 'level']) };
    }
    case 'switch':
    case 'siren':
      return { can: ['on', 'off'] };
    case 'fan':
      return { can: offered([true, 'on'], [true, 'off'], [has(1), 'level']) };
    case 'cover':
      return { can: offered([has(1), 'open'], [has(2), 'close'], [has(8), 'stop'], [has(4), 'level']) };
    case 'lock':
      return a.code_format ? { can: [], needsCode: true } : { can: ['lock', 'unlock'] };
    case 'climate': {
      const modes = Array.isArray(a.hvac_modes) ? a.hvac_modes : [];
      return { can: offered([has(1), 'target'], [modes.length > 0, 'mode']) };
    }
    case 'media':
      return {
        can: offered([has(128), 'on'], [has(256), 'off'], [has(16384), 'play'], [has(1), 'pause'], [has(32), 'next'], [has(16), 'previous'], [has(4), 'level']),
      };
    case 'alarm': {
      const arm = a.code_arm_required === true && a.code_format ? [] : offered([has(1), 'arm_home'], [has(2), 'arm_away'], [has(4), 'arm_night']);
      return a.code_format ? { can: arm, needsCode: true } : { can: [...arm, 'disarm'] };
    }
    case 'vacuum':
      return { can: offered([has(8192), 'start'], [has(8), 'stop'], [has(16), 'dock']) };
    case 'run':
      return { can: ['run'] };
    default:
      return { can: [] };
  }
}

export function describeDevice(state: HaState, room?: string): HomeDevice | undefined {
  const kind = kindOf(state);
  if (!kind) return undefined;
  const a = state.attributes;
  // a scene's or a button's state is when it last ran, «unknown» before the first time: it runs all the same
  const available = state.state !== 'unavailable' && (kind === 'run' || state.state !== 'unknown');
  const deviceClass = text(a.device_class);
  const level =
    kind === 'light'
      ? number(a.brightness) !== undefined
        ? percent((number(a.brightness)! / 255) * 100)
        : undefined
      : kind === 'cover'
        ? number(a.current_position)
        : kind === 'media'
          ? number(a.volume_level) !== undefined
            ? percent(number(a.volume_level)! * 100)
            : undefined
          : kind === 'fan'
            ? number(a.percentage)
            : undefined;
  const { can, needsCode } = abilities(state, kind);
  const artist = text(a.media_artist);
  const track = text(a.media_title);
  return {
    id: state.entity_id,
    name: text(a.friendly_name) ?? state.entity_id,
    kind,
    ...(room ? { room } : {}),
    state: state.state,
    available,
    active: kind === 'run' ? false : kind === 'climate' ? available && state.state !== 'off' : ACTIVE.has(state.state),
    ...(deviceClass ? { deviceClass } : {}),
    ...(text(a.unit_of_measurement) ? { unit: text(a.unit_of_measurement) } : {}),
    ...(level !== undefined ? { level } : {}),
    ...(kind === 'climate'
      ? {
          ...(number(a.current_temperature) !== undefined ? { current: number(a.current_temperature) } : {}),
          ...(number(a.temperature) !== undefined ? { target: number(a.temperature) } : {}),
          min: number(a.min_temp) ?? 7,
          max: number(a.max_temp) ?? 35,
          step: number(a.target_temp_step) ?? 0.5,
          mode: state.state,
          modes: strings(a.hvac_modes),
        }
      : {}),
    ...(kind === 'media' && track ? { title: artist ? `${artist} — ${track}` : track } : {}),
    guarded: kind === 'lock' || kind === 'alarm' || kind === 'siren' || (kind === 'cover' && GUARDED_COVERS.has(deviceClass ?? '')),
    can: available ? can : [],
    ...(needsCode ? { needsCode } : {}),
  };
}

export function mayView(actor: HomeActor, grant: HomeGrant, device: Pick<HomeDevice, 'id' | 'room'>): boolean {
  return isAdmin(actor) || grant.all || grant.devices.includes(device.id) || (device.room !== undefined && grant.rooms.includes(device.room));
}

export function mayControl(actor: HomeActor, grant: HomeGrant, device: Pick<HomeDevice, 'id' | 'room' | 'guarded'>): boolean {
  return isAdmin(actor) || (mayView(actor, grant, device) && grant.control && (!device.guarded || grant.guarded));
}

export interface HomeCall {
  domain: string;
  service: string;
  data: Record<string, unknown>;
}

function inRange(value: unknown, min: number, max: number, what: string): number {
  // a text or a boolean is no level: Number('') is 0 and would close the curtain
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new HomeError('invalid', `${what} is a number from ${min} to ${max}`);
  return value;
}

/** The service of Home Assistant that does the action; only what the device can do, on this one device. */
export function callFor(device: HomeDevice, action: string, value?: unknown): HomeCall {
  if (!(HOME_ACTIONS as readonly string[]).includes(action)) throw new HomeError('invalid', 'unknown action');
  if (!device.available) throw new HomeError('unavailable', `${device.name} does not answer`);
  if (!device.can.includes(action as HomeAction)) throw new HomeError('invalid', `${device.name} cannot do this`);
  const domain = domainOf(device.id);
  const of = (service: string, data: Record<string, unknown> = {}): HomeCall => ({ domain, service, data: { ...data, entity_id: device.id } });
  switch (action as HomeAction) {
    case 'on':
      return of('turn_on');
    case 'off':
      return of('turn_off');
    case 'level': {
      const level = Math.round(inRange(value, 0, 100, 'the level'));
      if (device.kind === 'light') return level === 0 ? of('turn_off') : of('turn_on', { brightness_pct: level });
      if (device.kind === 'cover') return of('set_cover_position', { position: level });
      if (device.kind === 'fan') return of('set_percentage', { percentage: level });
      return of('volume_set', { volume_level: level / 100 });
    }
    case 'open':
      return of('open_cover');
    case 'close':
      return of('close_cover');
    case 'stop':
      return of(device.kind === 'vacuum' ? 'stop' : 'stop_cover');
    case 'lock':
      return of('lock');
    case 'unlock':
      return of('unlock');
    case 'target':
      return of('set_temperature', { temperature: inRange(value, device.min ?? 7, device.max ?? 35, 'the temperature') });
    case 'mode': {
      if (typeof value !== 'string' || !device.modes?.includes(value)) throw new HomeError('invalid', `${device.name} has no such mode`);
      return of('set_hvac_mode', { hvac_mode: value });
    }
    case 'play':
      return of('media_play');
    case 'pause':
      return of('media_pause');
    case 'next':
      return of('media_next_track');
    case 'previous':
      return of('media_previous_track');
    case 'arm_home':
    case 'arm_away':
    case 'arm_night':
      return of(`alarm_${action}`);
    case 'disarm':
      return of('alarm_disarm');
    case 'start':
      return of('start');
    case 'dock':
      return of('return_to_base');
    case 'run':
      return domain === 'automation' ? of('trigger') : domain === 'button' ? of('press') : of('turn_on');
  }
}

export interface HomeRoom {
  id: string;
  name: string;
}

export interface HomePicture {
  rev: number;
  devices: HomeDevice[];
  rooms: HomeRoom[];
}

/**
 * The devices of the home as they are now. The page asks every few seconds and says the number it has: nothing has
 * changed since, nothing is sent (a home of 400 entities is 100 KB). The number starts at the time of the start, so a
 * page left open over a restart of the plugin never takes the new picture for the one it has.
 */
export class HomeBook {
  private devices = new Map<string, HomeDevice>();
  private raw = new Map<string, string>();
  private rooms: HomeRoom[] = [];
  private revision = Date.now();

  constructor(private readonly placeOf: (entityId: string) => { shown: boolean; room?: string }) {}

  get rev(): number {
    return this.revision;
  }

  get size(): number {
    return this.devices.size;
  }

  replace(states: HaState[], rooms: HomeRoom[]): void {
    this.devices.clear();
    this.raw.clear();
    this.rooms = [...rooms].sort((a, b) => a.name.localeCompare(b.name));
    for (const state of states) this.put(state);
    this.revision++;
  }

  update(entityId: string, state: HaState | null): void {
    const before = this.raw.get(entityId);
    if (state) this.put(state);
    else {
      this.devices.delete(entityId);
      this.raw.delete(entityId);
    }
    // a power meter writes the same reading again and again: the page is not sent what did not change
    if (this.raw.get(entityId) !== before) this.revision++;
  }

  private put(state: HaState): void {
    const place = this.placeOf(state.entity_id);
    const device = place.shown ? describeDevice(state, place.room) : undefined;
    if (!device) {
      this.devices.delete(state.entity_id);
      this.raw.delete(state.entity_id);
      return;
    }
    this.devices.set(device.id, device);
    this.raw.set(device.id, JSON.stringify(device));
  }

  get(entityId: string): HomeDevice | undefined {
    return this.devices.get(entityId);
  }

  /** What this user sees, with only the actions they may do. */
  picture(actor: HomeActor, grant: HomeGrant): HomePicture {
    const devices = [...this.devices.values()]
      .filter((device) => mayView(actor, grant, device))
      .map((device) => (mayControl(actor, grant, device) ? device : { ...device, can: [] }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const used = new Set(devices.map((device) => device.room));
    return { rev: this.revision, devices, rooms: this.rooms.filter((room) => used.has(room.id)) };
  }
}
