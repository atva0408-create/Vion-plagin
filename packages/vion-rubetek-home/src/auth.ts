/**
 * The Rubetek cloud sign-in — the app's OAuth client, the code requests and the two-step token exchange the
 * rubetek_login.py probe runs, with the wrapper's refresh on top. The tokens are the wire's own snake_case JSON:
 * secret/tokens.json of the probes round-trips through a FileStore unchanged. Nothing secret is printed.
 */
import { randomInt } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { AuthorizationRequiredError } from './errors.js';
import { sendJson, type HttpOptions } from './http.js';

export const CCC_URL = 'https://ccc.rubetek.com/';
export const IOT_URL = 'https://iot.rubetek.com/';
/** The OAuth client of the Rubetek Android app — public, it lives inside the app. */
export const CLIENT_ID = 'ckvfvkClm2IdPrkSlvWSe3KiEWJOAbyKOQR5giCYYAo';
export const APP_CLIENT_ID = 'rubetek_android';

const UID_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** The 16-character device id the clouds know the installation by — the app's own header. */
export function generateDeviceId(): string {
  let id = '';
  for (let i = 0; i < 16; i++) id += UID_CHARSET[randomInt(UID_CHARSET.length)];
  return id;
}

/** The tokens of the sign-in, in the wire's own snake_case — the file store round-trips them unchanged. */
export interface RubetekTokens {
  device_id: string;
  access_token?: string;
  refresh_token?: string;
  iot_access_token?: string;
  iot_refresh_token?: string;
}

export interface TokenStore {
  load(): Promise<RubetekTokens | null>;
  save(tokens: RubetekTokens): Promise<void>;
}

/** The tokens in memory only — for a consumer that keeps them itself. */
export class MemoryStore implements TokenStore {
  tokens: RubetekTokens | null;

  constructor(tokens: RubetekTokens | null = null) {
    this.tokens = tokens;
  }

  load(): Promise<RubetekTokens | null> {
    return Promise.resolve(this.tokens);
  }

  save(tokens: RubetekTokens): Promise<void> {
    this.tokens = tokens;
    return Promise.resolve();
  }
}

/** The tokens in a JSON file — the secret/tokens.json shape the probes write. */
export class FileStore implements TokenStore {
  constructor(private readonly path: string) {}

  async load(): Promise<RubetekTokens | null> {
    try {
      return JSON.parse(await readFile(this.path, 'utf8')) as RubetekTokens;
    } catch {
      return null;
    }
  }

  async save(tokens: RubetekTokens): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await writeFile(this.path, JSON.stringify(tokens), 'utf8');
  }
}

/** The headers every request carries — the Rubetek app's own, as the wrapper and the probes send them. */
export function rubetekHeaders(deviceId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'Content-Type': 'application/json; charset=UTF-8',
    'Cache-Control': 'no-cache',
    'Device-Client-UID': deviceId,
    'Device-Client-App': 'Rubetek',
    'Accept-Language': 'ru',
    'Device-Client-OS': 'Linux',
    'User-Agent': `Ruband/vion (VION; Linux; id: ${deviceId})`,
    ...extra,
  };
}

export interface RubetekAuthOptions {
  clientSecret?: string;
  cccUrl?: string;
  iotUrl?: string;
  store?: TokenStore;
  http?: HttpOptions;
}

/**
 * The sign-in and the refresh of one account. The CCC access token lives about an hour; the refresh swaps it
 * and re-issues the IoT token behind it. The store keeps the new tokens when one is given.
 */
export class RubetekAuth {
  readonly tokens: RubetekTokens;
  readonly cccUrl: string;
  readonly iotUrl: string;
  readonly #clientSecret: string | undefined;
  private readonly store: TokenStore | null;
  private readonly http: HttpOptions;

  constructor(tokens: RubetekTokens, options: RubetekAuthOptions = {}) {
    this.#clientSecret = options.clientSecret?.trim();
    this.tokens = tokens;
    this.cccUrl = options.cccUrl ?? CCC_URL;
    this.iotUrl = options.iotUrl ?? IOT_URL;
    this.store = options.store ?? null;
    this.http = options.http ?? {};
  }

  get deviceId(): string {
    return this.tokens.device_id;
  }

  get accessToken(): string | undefined {
    return this.tokens.access_token;
  }

  get iotAccessToken(): string | undefined {
    return this.tokens.iot_access_token;
  }

  /** The sign-in step one: the cloud calls (flashes), emails or texts the code. */
  async requestCode(target: { phone: string } | { email: string }, method: 'flash_call' | 'email' | 'sms' = 'flash_call'): Promise<void> {
    const codeRequest: Record<string, unknown> = { length: method === 'flash_call' && 'phone' in target ? 4 : 6, method };
    if ('phone' in target) codeRequest.phone = target.phone;
    else codeRequest.email = target.email;
    await sendJson(this.http, `${this.iotUrl}api/v1/code_requests`, {
      method: 'POST',
      headers: rubetekHeaders(this.deviceId),
      body: { code_request: codeRequest },
    });
  }

  /** The sign-in step two: the code becomes the IoT token, and the IoT token becomes the CCC pair. */
  async verifyCode(code: string, target: { phone: string } | { email: string }): Promise<RubetekTokens> {
    if (!this.#clientSecret) throw new Error('Rubetek client secret is required for verification');
    const params: Record<string, string> = { client_id: CLIENT_ID, client_secret: this.#clientSecret, grant_type: 'password', code };
    if ('phone' in target) params.phone = target.phone;
    else params.email = target.email;
    const iot = (await sendJson(this.http, `${this.iotUrl}oauth/token`, {
      method: 'POST',
      headers: rubetekHeaders(this.deviceId, { 'User-Agent': 'okhttp/4.12.0' }),
      params,
    })) as Record<string, unknown>;
    this.tokens.iot_access_token = typeof iot.access_token === 'string' ? iot.access_token : '';
    if (typeof iot.refresh_token === 'string') this.tokens.iot_refresh_token = iot.refresh_token;
    const ccc = (await sendJson(this.http, `${this.cccUrl}v5/oauth/iot`, {
      method: 'POST',
      headers: rubetekHeaders(this.deviceId),
      body: { client_id: APP_CLIENT_ID, token: `Bearer ${this.tokens.iot_access_token ?? ''}` },
    })) as Record<string, unknown>;
    if (typeof ccc.access_token === 'string') this.tokens.access_token = ccc.access_token;
    if (typeof ccc.refresh_token === 'string') this.tokens.refresh_token = ccc.refresh_token;
    await this.persist();
    return this.tokens;
  }

  /** The refresh: the CCC access token and the IoT token behind it — the wrapper's refresh_tokens. */
  async refresh(): Promise<RubetekTokens> {
    if (!this.tokens.refresh_token) throw new AuthorizationRequiredError('no refresh token — sign in first');
    const acc = (await sendJson(this.http, `${this.cccUrl}v5/oauth/access_token`, {
      method: 'POST',
      headers: rubetekHeaders(this.deviceId),
      body: { client_id: APP_CLIENT_ID, grant_type: 'refresh_token', refresh_token: this.tokens.refresh_token },
    })) as Record<string, unknown>;
    if (typeof acc.access_token === 'string') this.tokens.access_token = acc.access_token;
    if (typeof acc.refresh_token === 'string') this.tokens.refresh_token = acc.refresh_token;
    const iot = (await sendJson(this.http, `${this.cccUrl}v5/iot/auth_token`, {
      method: 'POST',
      headers: rubetekHeaders(this.deviceId, { Authorization: `Bearer ${this.tokens.access_token ?? ''}`, Accept: 'application/json' }),
      body: { client_id: CLIENT_ID },
    })) as Record<string, unknown>;
    if (typeof iot.access_token === 'string') this.tokens.iot_access_token = iot.access_token;
    await this.persist();
    return this.tokens;
  }

  private async persist(): Promise<void> {
    await this.store?.save(this.tokens);
  }

  /** The CCC header pair — the access token the v5/v6 endpoints want. */
  cccHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.tokens.access_token ?? ''}` };
  }

  /** The IOT header pair — the IoT token the api/personal endpoints want. */
  iotHeaders(): Record<string, string> {
    return { Authorization: `Bearer ${this.tokens.iot_access_token ?? ''}` };
  }
}
