import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';

import { LinkError } from './bridge.js';

import type { Brand, Connection, Found } from './bridge.js';
import type { Channel, Profile } from './store.js';
import type { JsonSchemaWithoutCallbacks } from '@camera-link/sdk-types';

export type Fields = Record<string, unknown>;
export type Mode = 'cloud' | 'lan';

/** Countries a vendor registers accounts in, when each has a server of its own. */
export interface Countries {
  /** English names by ISO code. */
  enumLabels: Record<string, string>;
  server(code: string): string;
}

export function form(brand: Brand, mode: Mode, countries?: Countries, country = ''): JsonSchemaWithoutCallbacks[] {
  const account = brand === 'Hikvision' && mode === 'cloud';
  const fields: JsonSchemaWithoutCallbacks[] = [];
  if (account && countries) {
    fields.push({
      type: 'string',
      key: 'country',
      title: 'Account country',
      description: 'The country chosen when the Hik-Connect account was registered.',
      placeholder: 'Choose a country',
      enum: Object.keys(countries.enumLabels),
      enumLabels: countries.enumLabels,
      defaultValue: country,
      required: true,
    });
  }
  if (!account) {
    fields.push(
      { type: 'string', key: 'name', title: 'Camera name', description: 'Use a distinct name for each channel.', required: true },
      mode === 'lan'
        ? {
            type: 'string',
            key: 'address',
            title: 'Local IPv4 address',
            description: 'Private network address of the camera or recorder.',
            placeholder: '192.168.1.64',
            required: true,
          }
        : {
            type: 'string',
            key: 'deviceSerial',
            title: 'Device serial number',
            description: 'From the device label or DMSS. Enable P2P on the device.',
            required: true,
            format: 'password',
          },
    );
  }
  fields.push(
    {
      type: 'string',
      key: 'username',
      title: account ? 'Hik-Connect account' : 'Device username',
      description: account ? 'Email, phone or username in Hik-Connect.' : 'Use a device account with permission to view this channel.',
      required: true,
    },
    {
      type: 'string',
      key: 'password',
      title: account ? 'Hik-Connect password' : 'Device password',
      description: 'Stored on this NVR for automatic reconnection.',
      format: 'password',
      required: true,
    },
  );
  if (!account) {
    fields.push(
      { type: 'number', key: 'channel', title: 'Channel', description: 'Usually 1 for a single camera.', defaultValue: 1, minimum: 1, maximum: 512 },
      {
        type: 'string',
        key: 'quality',
        title: 'Video stream',
        description: 'Choose the substream for a slow connection.',
        enum: ['main', 'sub'],
        enumLabels: { main: 'Main stream', sub: 'Substream' },
        defaultValue: 'main',
      },
      {
        type: 'number',
        key: 'port',
        title: 'RTSP port',
        description: 'The port and device account apply to all channels. Adding the same channel again updates its connection.',
        defaultValue: 554,
        minimum: 1,
        maximum: 65535,
      },
    );
  }
  return fields;
}

function read(value: unknown, max: number, trim = true): string {
  if (typeof value !== 'string' || value.length > max || !value.trim() || /[\p{Cc}]/u.test(value)) throw new LinkError('input');
  return trim ? value.trim() : value;
}

function number(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) throw new LinkError('input');
  return value;
}

// The form sends the code. The assistant may write the name, in any language of the interface.
function countryCode(value: unknown, { enumLabels }: Countries): string {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const names = ['en', 'ru', 'de'].map((language) => new Intl.DisplayNames([language], { type: 'region' }));
  const code = Object.keys(enumLabels).find((id) => [id, enumLabels[id], ...names.map((name) => name.of(id))].some((name) => name?.toLowerCase() === text));
  if (!code) throw new LinkError('pick');
  return code;
}

function lanTarget(value: unknown): string {
  const ip = read(value, 15);
  if (!isIPv4(ip) || !/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)) throw new LinkError('input');
  return ip;
}

function serial(value: unknown): string {
  const id = read(value, 64);
  if (!/^[a-zA-Z0-9_-]{4,64}$/.test(id)) throw new LinkError('input');
  return id;
}

function profile(connection: Connection, channels: Channel[]): Profile {
  const { brand, mode, target, port } = connection;
  const id = createHash('sha256')
    .update(JSON.stringify([brand, mode, target, mode === 'lan' ? port : 0]))
    .digest('hex')
    .slice(0, 24);
  return { id, connection, channels };
}

export function parseInput(brand: Brand, mode: Mode, values: Fields, countries?: Countries): Profile {
  const username = read(values.username, 254);
  const password = read(values.password, 512, false);
  if (brand === 'Hikvision' && mode === 'cloud') {
    const country = countries && { country: countryCode(values.country, countries) };
    return profile({ brand, mode: 'discover', username, password, target: '', port: 554, ...country }, []);
  }
  const target = mode === 'lan' ? lanTarget(values.address) : serial(values.deviceSerial).toUpperCase();
  const port = number(values.port ?? 554, 65535);
  const channel = number(values.channel ?? 1, 512);
  const name = read(values.name, 96);
  if (values.quality !== undefined && values.quality !== 'main' && values.quality !== 'sub') throw new LinkError('input');
  return profile({ brand, mode, target, port, username, password }, [{ channel, name, model: mode === 'lan' ? 'RTSP' : 'P2P', sub: values.quality === 'sub' }]);
}

export function hikProfiles(auth: Connection, found: Found[]): Profile[] {
  const devices = new Map<string, Profile>();
  for (const item of found) {
    if (item.Subtype !== 'main' && item.Subtype !== 'sub') continue;
    const target = serial(item.Serial);
    const channel = number(item.Channel, 512);
    const device = devices.get(target) ?? profile({ ...auth, mode: 'cloud', target }, []);
    devices.set(target, device);
    const known = device.channels.find((c) => c.channel === channel);
    if (known) {
      if (item.Subtype === 'main') known.sub = false;
      continue;
    }
    const clean = (s: string) =>
      s
        .replace(/[\p{Cc}]/gu, ' ')
        .trim()
        .slice(0, 80);
    const model = clean(item.DeviceType) || 'Hik-Connect';
    let name = clean(item.DeviceName) || model;
    if (name.includes(target)) name = model;
    device.channels.push({ channel, name: name + ' · ' + channel, model, sub: item.Subtype === 'sub' });
  }
  return [...devices.values()];
}

export function mergeProfiles(saved: Profile[], updates: Profile[]): Profile[] {
  const byId = new Map(saved.map((entry) => [entry.id, entry]));
  for (const entry of updates) {
    const current = byId.get(entry.id);
    const channels = new Map(current?.channels.map((item) => [item.channel, item]));
    for (const item of entry.channels) channels.set(item.channel, item);
    byId.set(entry.id, { ...entry, channels: [...channels.values()] });
  }
  const all = [...byId.values()];
  if (all.length > 256 || all.reduce((n, d) => n + d.channels.length, 0) > 500) throw new LinkError('limit');
  return all;
}

export function nativeId(device: Profile, item: Channel): string {
  return device.id + '-' + item.channel;
}
