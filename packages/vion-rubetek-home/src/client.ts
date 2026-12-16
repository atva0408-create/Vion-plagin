/**
 * The Rubetek home client — one face over the two clouds: the CCC endpoints behind the access token (the user,
 * the houses, the live device list, the events) and the IOT endpoints behind the IoT token (the devices, the
 * relays and their unlock, the parameter writes, the WebRTC tokens). The 401s refresh the tokens and go again;
 * the 429s wait the backoff. The events endpoint stays empty in practice, so the watch diffs the device list.
 */
import { generateDeviceId, RubetekAuth, rubetekHeaders, type RubetekTokens, type TokenStore } from './auth.js';
import { UnknownError } from './errors.js';
import { sendJson, type HttpOptions, type SendInit } from './http.js';
import {
  asRecord,
  parseCamera,
  parseHouse,
  parseHouseDevice,
  parseIotDevice,
  parseIntercom,
  parseUser,
  type CameraDevice,
  type House,
  type HouseDevice,
  type Intercom,
  type IotDevice,
  type RubetekUser,
} from './models.js';

export interface RubetekHomeOptions {
  clientSecret?: string;
  cccUrl?: string;
  iotUrl?: string;
  /** the tokens to start with — when absent the store is read */
  tokens?: RubetekTokens;
  store?: TokenStore;
  http?: HttpOptions;
}

/** The list inside an answer: the bare array, or the array under one of the keys the clouds use. */
function listOf(res: unknown, ...keys: string[]): unknown[] {
  if (Array.isArray(res)) return res;
  const o = asRecord(res);
  for (const key of keys) {
    const value = o[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

export class RubetekHomeClient {
  readonly auth: RubetekAuth;
  private readonly cccUrl: string;
  private readonly iotUrl: string;
  private readonly http: HttpOptions;

  constructor(auth: RubetekAuth, options: RubetekHomeOptions = {}) {
    this.auth = auth;
    this.cccUrl = options.cccUrl ?? auth.cccUrl;
    this.iotUrl = options.iotUrl ?? auth.iotUrl;
    this.http = {
      ...options.http,
      onUnauthorized: options.http?.onUnauthorized ?? (async () => { await auth.refresh(); }),
    };
  }

  /** The client over stored (or fresh) tokens — the file store keeps the wire's own snake_case JSON. */
  static async open(options: RubetekHomeOptions = {}): Promise<RubetekHomeClient> {
    let tokens = options.tokens;
    if (!tokens && options.store) tokens = (await options.store.load()) ?? undefined;
    const auth = new RubetekAuth(tokens ?? { device_id: generateDeviceId() }, {
      cccUrl: options.cccUrl,
      iotUrl: options.iotUrl,
      clientSecret: options.clientSecret,
      store: options.store,
      http: options.http,
    });
    return new RubetekHomeClient(auth, options);
  }

  private ccc(path: string, init: SendInit = {}): Promise<unknown> {
    return sendJson(this.http, `${this.cccUrl}${path}`, {
      ...init,
      headers: rubetekHeaders(this.auth.deviceId, { ...this.auth.cccHeaders(), ...init.headers }),
    });
  }

  private iot(path: string, init: SendInit = {}): Promise<unknown> {
    return sendJson(this.http, `${this.iotUrl}${path}`, {
      ...init,
      headers: rubetekHeaders(this.auth.deviceId, { ...this.auth.iotHeaders(), ...init.headers }),
    });
  }

  // ---- CCC: the account, the houses, the live device list, the events ----

  /** The profile of the account. */
  async getUser(): Promise<RubetekUser> {
    return parseUser(await this.ccc('v5/user'));
  }

  /** The houses of the account. */
  async getHouses(): Promise<House[]> {
    return listOf(await this.ccc('v6/houses'), 'houses', 'data').map(parseHouse);
  }

  /** The live device list of a house — every record with its custom_data, state and online flag. */
  async getHouseDevices(houseId: string, params: { page?: number; perPage?: number } = {}): Promise<HouseDevice[]> {
    const res = await this.ccc(`v6/houses/${houseId}/devices`, { params: { page: params.page ?? 1, per_page: params.perPage ?? 500 } });
    return listOf(res, 'devices').map(parseHouseDevice);
  }

  /** The events of a house — the endpoint answers, the list stays empty in practice. */
  async getHouseEvents(houseId: string, params: Record<string, string> = {}): Promise<unknown[]> {
    return listOf(await this.ccc(`v6/houses/${houseId}/events`, { params }), 'events');
  }

  // ---- IOT: the devices, the relays, the writes ----

  /** The IOT device list of a house; the cameras only or everything but the cameras, as the q filter takes it. */
  async getIotDevices(houseId: string, opts: { cameras?: boolean } = {}): Promise<(IotDevice | CameraDevice)[]> {
    const res = await this.iot(`api/personal/v1/homes/${houseId}/devices`, {
      params: {
        page: 1,
        per_page: 500,
        include_deleted: 'true',
        [opts.cameras ? 'q[model_type_eq]' : 'q[model_type_not_eq]']: 'Cameras::Device',
      },
    });
    return listOf(res, 'devices').map((raw) => (opts.cameras ? parseCamera(raw) : parseIotDevice(raw)));
  }

  /** The relays (intercoms) of a house. */
  async getRelays(houseId: string): Promise<Intercom[]> {
    return listOf(await this.iot(`api/personal/v1/homes/${houseId}/relays`)).map(parseIntercom);
  }

  /** Opens the door — the relay's unlock, the empty body the cloud wants. */
  async unlockRelay(relayId: number): Promise<unknown> {
    return this.iot(`api/personal/v1/relays/${relayId}/unlock`, { method: 'POST', body: {} });
  }

  /** The writable surface of a device record: the parameters (name, room, icon, …) and the custom_data. */
  async patchDevice(houseId: string, deviceId: string, patch: { parameters?: Record<string, unknown>; custom_data?: Record<string, unknown> }): Promise<unknown> {
    return this.iot(`api/personal/v1/homes/${houseId}/devices/${deviceId}`, { method: 'PATCH', body: patch });
  }

  /** The WebRTC signalling token — 403 no_permission on every variant today; the hole the cloud keeps. */
  async getWebrtcToken(houseId: string, deviceId: string, kind: 'relays' | 'devices' = 'devices'): Promise<string> {
    const path = kind === 'relays'
      ? `api/personal/v1/relays/${deviceId}/webrtc_token`
      : `api/personal/v1/homes/${houseId}/devices/${deviceId}/webrtc_token`;
    const res = asRecord(await this.iot(path));
    const token = typeof res.token === 'string' ? res.token : '';
    if (!token) throw new UnknownError(`empty webrtc_token for ${kind} ${deviceId}`, undefined, res);
    return token;
  }

  /**
   * The device watch: polls the live list and reports the records whose online flag, updated_at or state changed.
   * The events endpoint stays empty, so the diff of the records is the event source. Returns the stop function.
   */
  watchDevices(houseId: string, onChange: (changed: HouseDevice[], all: HouseDevice[]) => void, periodMs = 30_000): () => void {
    const seen = new Map<string, string>();
    const poll = async (): Promise<void> => {
      let devices: HouseDevice[];
      try {
        devices = await this.getHouseDevices(houseId);
      } catch {
        return; // a failed poll is not the end of the watch
      }
      const changed: HouseDevice[] = [];
      for (const device of devices) {
        const fingerprint = JSON.stringify([device.online ?? null, device.updatedAt ?? null, device.state]);
        const prev = seen.get(device.id);
        seen.set(device.id, fingerprint);
        if (prev !== undefined && prev !== fingerprint) changed.push(device);
      }
      if (changed.length) onChange(changed, devices);
    };
    const timer = setInterval(() => {
      void poll();
    }, periodMs);
    timer.unref();
    void poll();
    return () => {
      clearInterval(timer);
    };
  }
}
