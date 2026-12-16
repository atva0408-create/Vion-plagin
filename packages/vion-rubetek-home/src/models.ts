/**
 * The models of the two clouds — the TypeScript twin of lib/models.py: the CCC house records (the live device
 * list with its custom_data, state and online flag) and the IOT device, camera and intercom records with their
 * before-validators (names from parameters, last activity from the state, camera urls from the state).
 */

/** The record guard: anything that is not an object reads as an empty one. */
export function asRecord(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

const str = (v: unknown): string | undefined => {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
};
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

/** The account profile the v5/user endpoint answers. */
export interface RubetekUser {
  id: string;
  phone?: string;
  lastName?: string;
  firstName?: string;
  middleName?: string;
}

export function parseUser(raw: unknown): RubetekUser {
  const o = asRecord(raw);
  return {
    id: str(o.id) ?? '',
    phone: str(o.phone),
    lastName: str(o.last_name),
    firstName: str(o.first_name),
    middleName: str(o.middle_name),
  };
}

/** A house of the account — the location becomes the address string, as the Python model builds it. */
export interface House {
  id: string;
  name: string;
  iotLockedId?: string;
  address?: string;
}

export function parseHouse(raw: unknown): House {
  const o = asRecord(raw);
  const addr = asRecord(asRecord(o.location).address);
  const parts = [str(addr.city), str(addr.street), str(addr.house)].filter((p): p is string => Boolean(p));
  return {
    id: str(o.id) ?? '',
    name: str(o.name) ?? '',
    iotLockedId: str(o.iot_locked_id),
    address: parts.length ? parts.join(', ') : undefined,
  };
}

/** The state of an IOT device — the status, the reading and its units. */
export interface DeviceState {
  status: string;
  currentValue: string;
  units: string;
  battery?: number;
  errorCode?: string;
}

function parseDeviceState(raw: unknown): DeviceState {
  const s = asRecord(raw);
  return {
    status: str(s.status) ?? '',
    currentValue: str(s.current_value) ?? '',
    units: str(s.units) ?? '',
    battery: num(s.battery),
    errorCode: str(s.error_code),
  };
}

/** An IOT device (a sensor, a relay, a plug) — name and room come from the parameters, the activity from the state. */
export interface IotDevice {
  id: string;
  naturalId: string;
  type: string;
  updatedAt?: string;
  name?: string;
  room?: string;
  lastActivity?: string;
  state: DeviceState;
}

export function parseIotDevice(raw: unknown): IotDevice {
  const o = asRecord(raw);
  const p = asRecord(o.parameters);
  const s = asRecord(o.state);
  return {
    id: str(o.id) ?? '',
    naturalId: str(o.natural_id) ?? '',
    type: str(o.type) ?? '',
    updatedAt: str(o.updated_at),
    name: str(p.name) ?? str(o.name),
    room: str(p.room) ?? str(o.room),
    lastActivity: str(s.last_activity),
    state: parseDeviceState(o.state),
  };
}

/** A camera of the house — the urls and the status live in its state, offline when the state is empty. */
export interface CameraDevice {
  id: string;
  naturalId: number;
  type: string;
  name?: string;
  status?: string;
  rtspUrl?: string;
  liveSnapshotUrl?: string;
}

export function parseCamera(raw: unknown): CameraDevice {
  const o = asRecord(raw);
  const p = asRecord(o.parameters);
  const s = asRecord(o.state);
  const natural = num(o.natural_id);
  return {
    id: str(o.id) ?? '',
    naturalId: natural ?? Number(str(o.natural_id) ?? '0'),
    type: str(o.type) ?? '',
    name: str(p.name) ?? str(o.name),
    status: str(s.status) ?? 'offline',
    rtspUrl: str(s.rtsp_url),
    liveSnapshotUrl: str(s.live_snapshot_url),
  };
}

/** An intercom (relay) — the visible name is the user_settings override when the owner set one. */
export interface Intercom {
  id: number;
  intercomId: number;
  bleAllowed: boolean;
  isBle: boolean;
  name: string;
  status: string;
  webrtcSupported: boolean;
  liveSnapshotUrl?: string;
  sipAccountExUser?: number;
  sipAccountProxy?: string;
  realName?: string;
}

export function parseIntercom(raw: unknown): Intercom {
  const o = asRecord(raw);
  const custom = str(asRecord(o.user_settings).custom_name);
  const own = str(o.name);
  return {
    id: num(o.id) ?? 0,
    intercomId: num(o.intercom_id) ?? 0,
    bleAllowed: bool(o.ble_allowed) ?? false,
    isBle: bool(o.is_ble) ?? false,
    name: custom ?? own ?? '',
    status: str(o.status) ?? '',
    webrtcSupported: bool(o.webrtc_supported) ?? false,
    liveSnapshotUrl: str(o.live_snapshot_url),
    sipAccountExUser: num(o.sip_account_ex_user),
    sipAccountProxy: str(o.sip_account_proxy),
    realName: custom !== undefined ? own : undefined,
  };
}

/** A CCC house device record — the live list v6/houses/{id}/devices answers, every field the cloud sends kept. */
export interface HouseDevice {
  id: string;
  naturalId: string;
  deviceClass: string;
  type: string;
  icon?: string;
  name?: string;
  room?: string;
  hidden?: boolean;
  favorite?: boolean;
  disabled?: boolean;
  online?: boolean;
  createdAt?: string;
  updatedAt?: string;
  localCcId?: string;
  parentId?: string;
  childMode?: string;
  customData: Record<string, unknown>;
  state: Record<string, unknown>;
}

export function parseHouseDevice(raw: unknown): HouseDevice {
  const o = asRecord(raw);
  return {
    id: str(o.id) ?? '',
    naturalId: str(o.natural_id) ?? '',
    deviceClass: str(o.class) ?? '',
    type: str(o.type) ?? '',
    icon: str(o.icon),
    name: str(o.name),
    room: str(o.room),
    hidden: bool(o.hidden),
    favorite: bool(o.favorite),
    disabled: bool(o.disabled),
    online: bool(o.online),
    createdAt: str(o.created_at),
    updatedAt: str(o.updated_at),
    localCcId: str(o.local_cc_id),
    parentId: str(o.parent_id),
    childMode: str(o.child_mode),
    customData: asRecord(o.custom_data),
    state: asRecord(o.state),
  };
}
