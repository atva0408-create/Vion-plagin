// The page «VION Home»: what of the home is shown, to whom, and the commands. The plugin runs against a stand-in for
// VION Home (REST and WebSocket as Home Assistant speaks them): the devices by room, a limited user, a command and the
// state after it, a refused command, a home that is down, a home bound by a code. Run: npx tsx spec/home.spec.ts
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import { API_EVENT } from '@camera.ui/sdk';
import { WebSocketServer } from 'ws';

import { asGrant, callFor, describeDevice, HomeBook } from '../src/home.js';
import HomeAssistant from '../src/index.js';

import type { AddressInfo } from 'node:net';
import type { WebSocket } from 'ws';
import type { HaState } from '../src/types.js';

const state = (entity_id: string, value: string, attributes: Record<string, unknown> = {}): HaState => ({ entity_id, state: value, attributes, last_changed: '' });

// ---- what a device can do, and the service it becomes ----
{
  const lamp = describeDevice(state('light.a', 'on', { friendly_name: 'Лампа', brightness: 128, supported_color_modes: ['brightness'] }), 'bed')!;
  assert.deepEqual([lamp.kind, lamp.active, lamp.level, lamp.can, lamp.guarded], ['light', true, 50, ['on', 'off', 'level'], false]);
  assert.deepEqual(callFor(lamp, 'level', 40), { domain: 'light', service: 'turn_on', data: { brightness_pct: 40, entity_id: 'light.a' } });
  assert.equal(callFor(lamp, 'level', 0).service, 'turn_off', 'nought is off, not the dimmest light');
  for (const wrong of ['', '40', true, -1, 101, Number.NaN, undefined, null]) assert.throws(() => callFor(lamp, 'level', wrong), /^HomeError|invalid:/);
  assert.throws(() => callFor(lamp, 'unlock'), /invalid:/, 'only what the device can do');
  assert.throws(() => callFor(lamp, 'constructor'), /invalid:/);

  assert.deepEqual(describeDevice(state('light.b', 'off', { supported_color_modes: ['onoff'] }))!.can, ['on', 'off'], 'a relay has no brightness');
  assert.deepEqual(describeDevice(state('light.c', 'unavailable', { supported_color_modes: ['brightness'] }))!.can, [], 'a lamp without power offers nothing');

  const lock = describeDevice(state('lock.door', 'locked'))!;
  assert.deepEqual([lock.guarded, lock.can], [true, ['lock', 'unlock']]);
  assert.deepEqual(
    [describeDevice(state('lock.pin', 'locked', { code_format: '^\\d{4}$' }))!.can, describeDevice(state('lock.pin', 'locked', { code_format: 'x' }))!.needsCode],
    [[], true],
  );

  assert.equal(describeDevice(state('cover.blind', 'open', { supported_features: 15, current_position: 100, device_class: 'blind' }))!.guarded, false);
  assert.equal(describeDevice(state('cover.gate', 'closed', { supported_features: 3, device_class: 'gate' }))!.guarded, true, 'a gate lets people in');

  const heat = describeDevice(
    state('climate.floor', 'heat', { supported_features: 1, hvac_modes: ['off', 'heat'], temperature: 22, current_temperature: 21.4, min_temp: 5, max_temp: 30 }),
  )!;
  assert.deepEqual([heat.current, heat.target, heat.can], [21.4, 22, ['target', 'mode']]);
  assert.deepEqual(callFor(heat, 'target', 23.5).data, { temperature: 23.5, entity_id: 'climate.floor' });
  assert.throws(() => callFor(heat, 'target', 45), /invalid:/, 'above what the device takes');
  assert.throws(() => callFor(heat, 'mode', 'cool'), /invalid:/);

  assert.equal(callFor(describeDevice(state('scene.film', 'unknown'))!, 'run').service, 'turn_on', 'a scene never run yet runs');
  assert.equal(callFor(describeDevice(state('automation.x', 'on'))!, 'run').service, 'trigger');
  assert.equal(callFor(describeDevice(state('button.x', 'unknown'))!, 'run').service, 'press');

  assert.equal(describeDevice(state('sensor.uptime', '5', { device_class: 'duration' })), undefined);
  assert.equal(describeDevice(state('sensor.t', '21.4', { device_class: 'temperature', unit_of_measurement: '°C' }))!.unit, '°C');
  assert.equal(describeDevice(state('constructor.x', 'on')), undefined);
}

// ---- a grant: anything wrong gives nothing ----
{
  assert.deepEqual(asGrant({ all: 'yes', rooms: 'bed', devices: [1, 'light.a', 'light.a'], control: 1, guarded: true }), {
    all: false,
    rooms: [],
    devices: ['light.a'],
    control: false,
    guarded: false,
    page: false,
  });
  assert.equal(asGrant({ control: true, guarded: true }).guarded, true);
  assert.equal(asGrant(null).all, false);
}

// ---- the number of the picture moves only when something did ----
{
  const book = new HomeBook(() => ({ shown: true, room: 'bed' }));
  book.replace([state('light.a', 'on')], [{ id: 'bed', name: 'Спальня' }]);
  const before = book.rev;
  book.update('light.a', state('light.a', 'on', { last_seen: 5 }));
  assert.equal(book.rev, before, 'an attribute the page does not show');
  book.update('sensor.uptime', state('sensor.uptime', '6'));
  assert.equal(book.rev, before, 'an entity the page does not show');
  book.update('light.a', state('light.a', 'off'));
  assert.equal(book.rev, before + 1);
  book.update('light.a', null);
  assert.equal(book.rev, before + 2);
}

// ---- the plugin with a stand-in for VION Home ----
const areas = [
  { area_id: 'bed', name: 'Спальня' },
  { area_id: 'hall', name: 'Прихожая' },
];
const registry = [
  { id: '1', entity_id: 'light.bed', area_id: 'bed' },
  { id: '2', entity_id: 'number.effect', area_id: 'bed', entity_category: 'config' },
  { id: '3', entity_id: 'lock.door', area_id: null, device_id: 'd1' },
  { id: '4', entity_id: 'light.hidden', hidden_by: 'user' },
  { id: '5', entity_id: 'binary_sensor.own', platform: 'cameraui' },
];
const states = new Map<string, HaState>(
  [
    state('light.bed', 'off', { friendly_name: 'Свет', supported_color_modes: ['brightness'] }),
    state('lock.door', 'locked', { friendly_name: 'Дверь' }),
    state('light.hidden', 'on'),
    state('light.away', 'on', { friendly_name: 'Без комнаты' }),
    state('binary_sensor.own', 'on', { device_class: 'motion' }),
    state('number.effect', '4'),
  ].map((s) => [s.entity_id, s]),
);
const called: string[] = [];
let refuse = false;
let echo = true;
let key = 'good';
const sockets = new Set<WebSocket>();
const tell = (event_type: string, data: unknown) => {
  for (const ws of sockets) ws.send(JSON.stringify({ type: 'event', id: 1, event: { event_type, data } }));
};
const change = (entityId: string, value: string) => {
  const next = { ...states.get(entityId)!, state: value };
  states.set(entityId, next);
  tell('state_changed', { entity_id: entityId, new_state: next });
};
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (part) => (body += part));
  req.on('end', () => {
    if (req.headers.authorization !== `Bearer ${key}`) return res.writeHead(401).end();
    if (req.url === '/api/states') return res.end(JSON.stringify([...states.values()]));
    if (req.url === '/api/services') return res.end('[]');
    const service = /^\/api\/services\/(\w+)\/(\w+)$/.exec(req.url ?? '');
    if (!service || refuse) return res.writeHead(500).end();
    const data = JSON.parse(body) as { entity_id: string };
    called.push(`${service[1]}.${service[2]} ${body}`);
    if (echo) change(data.entity_id, service[2] === 'turn_on' ? 'on' : service[2] === 'unlock' ? 'unlocked' : 'off');
    res.end('[]');
  });
});
const wss = new WebSocketServer({ server, path: '/api/websocket' });
wss.on('connection', (ws) => {
  sockets.add(ws);
  ws.on('close', () => sockets.delete(ws));
  ws.send(JSON.stringify({ type: 'auth_required' }));
  ws.on('message', (raw) => {
    const message = JSON.parse(String(raw)) as { id?: number; type: string; access_token?: string };
    if (message.type === 'auth') return ws.send(JSON.stringify({ type: message.access_token === key ? 'auth_ok' : 'auth_invalid' }));
    const answers: Record<string, unknown> = {
      'config/entity_registry/list': registry,
      'config/area_registry/list': areas,
      'config/device_registry/list': [{ id: 'd1', area_id: 'hall' }],
      get_panels: {
        logbook: { component_name: 'logbook', url_path: 'logbook', title: 'logbook' },
        config: { component_name: 'config', url_path: 'config', title: 'config', require_admin: true },
        profile: { component_name: 'profile', url_path: 'profile', title: null },
        lovelace: { component_name: 'lovelace', url_path: 'lovelace', title: null },
        'media-browser': { component_name: 'media-browser', url_path: 'media-browser', title: 'media_browser' },
        'dashboard-wall': { component_name: 'lovelace', url_path: 'dashboard-wall', title: 'Планшет' },
        'dashboard-boss': { component_name: 'lovelace', url_path: 'dashboard-boss', title: 'Хозяину', require_admin: true },
        odd: { component_name: 'lovelace', url_path: '../api', title: 'x' },
      },
      get_config: { location_name: 'Наш дом', version: '2026.10.1', components: ['light', 'bighome'] },
    };
    ws.send(JSON.stringify({ id: message.id, type: 'result', success: true, result: answers[message.type] ?? null }));
  });
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const listeners = new Map<string, () => void>();
const api = { on: (event: string, fn: () => void) => listeners.set(event, fn) } as never;
const lines: string[] = [];
const write = (...parts: unknown[]) => void lines.push(parts.map(String).join(' '));
const logger = { log: write, warn: write, error: write, debug: () => {} } as never;
const storage = { values: { host, token: 'good' } as Record<string, unknown>, saved: 0, save: async () => void storage.saved++ };
const plugin = new HomeAssistant(logger, api, storage as never);
const run = plugin as unknown as { start(): Promise<void>; stop(): Promise<void> };

let link: { bound: boolean; url?: string; token?: string } = { bound: false };
let told: (event: { type: string; data: unknown }) => void = () => {};
let begin = () => {};
const linkedApi = {
  on: (event: string, fn: () => void) => event === API_EVENT.FINISH_LAUNCHING && (begin = fn),
  coreManager: { homeLink: async () => link, onEvent: { subscribe: (next: typeof told) => ((told = next), { unsubscribe() {} }) } },
} as never;
const linkedStorage = { values: {} as Record<string, unknown>, save: async () => {} };
const linked = new HomeAssistant(logger, linkedApi, linkedStorage as never);

const owner = { userId: 'o', role: 'master', name: 'хозяин' };
const guest = { userId: 'g', role: 'user', name: 'няня' };
const until = async (test: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) {
    if (await test()) return;
    await sleep(20);
  }
  assert.fail('waited too long');
};

try {
  assert.deepEqual((await plugin.homeState(owner)).problem, 'connecting');
  await run.start();
  await until(async () => (await plugin.homeState(owner)).connected);

  const seen = await plugin.homeState(owner);
  assert.deepEqual([seen.vionHome, seen.name, seen.version, seen.url, seen.admin], [true, 'Наш дом', '2026.10.1', host, true]);
  assert.deepEqual(
    seen.devices!.map((device) => [device.id, device.room]),
    [
      ['light.away', undefined],
      ['lock.door', 'hall'],
      ['light.bed', 'bed'],
    ],
    'a setting, a hidden entity and our own are not shown; the lock stands where its device does',
  );
  assert.deepEqual(await plugin.homeState(owner, seen.rev).then((s) => [s.same, s.devices]), [true, undefined], 'nothing changed, nothing sent');

  // a user nobody has given anything: sees nothing, switches nothing, learns nothing
  const none = await plugin.homeState(guest);
  assert.deepEqual([none.granted, none.devices, none.rooms, none.url, none.version], [false, [], [], undefined, undefined]);
  await assert.rejects(plugin.homeCommand(guest, 'light.bed', 'on'), /^HomeError: not_found|not_found:/);
  await assert.rejects(plugin.homeAccess(guest), /forbidden:/);
  await assert.rejects(plugin.homeSetAccess(guest, 'g', { all: true, control: true, guarded: true }), /forbidden:/);
  for (const nobody of [undefined, {}, { userId: 'g' }, { userId: 'g', role: 'root' }]) await assert.rejects(plugin.homeState(nobody), /forbidden:/);

  // the bedroom to look at, then to switch; the door stays closed for them until given apart
  await plugin.homeSetAccess(owner, 'g', { rooms: ['bed'] });
  const looks = await plugin.homeState(guest);
  assert.deepEqual([looks.devices!.map((device) => [device.id, device.can]), looks.rooms], [[['light.bed', []]], [{ id: 'bed', name: 'Спальня' }]]);
  await assert.rejects(plugin.homeCommand(guest, 'light.bed', 'on'), /forbidden:/);
  await plugin.homeSetAccess(owner, 'g', { all: true, control: true });
  await assert.rejects(plugin.homeCommand(guest, 'lock.door', 'unlock'), /forbidden:/);
  assert.equal(called.length, 0);
  assert.equal((await plugin.homeCommand(guest, 'light.bed', 'on')).device!.active, true, 'the answer is the state after the command');
  await plugin.homeSetAccess(owner, 'g', { all: true, control: true, guarded: true });
  assert.equal((await plugin.homeCommand(guest, 'lock.door', 'unlock')).device!.state, 'unlocked');
  assert.deepEqual(called, ['light.turn_on {"entity_id":"light.bed"}', 'lock.unlock {"entity_id":"lock.door"}']);
  assert.ok(
    lines.some((line) => line.includes('няня') && line.includes('lock.door') && line.includes('unlock')),
    'who opened the door is in the log',
  );
  await plugin.homeSetAccess(owner, 'g', {});
  assert.deepEqual([(await plugin.homeState(guest)).granted, Object.keys((await plugin.homeAccess(owner)).grants)], [false, []], 'taken back');
  assert.equal(storage.saved, 4 + 0, 'every change is kept');

  // the home itself in a window: an admin, or whom one lets; that alone opens no device
  assert.deepEqual([(await plugin.homeState(owner)).page, (await plugin.homeState(guest)).page], [true, false]);
  assert.deepEqual(await plugin.homePage(owner), { url: host, pages: [] }, 'the menu is not asked for at every step');
  await assert.rejects(plugin.homePage(guest), /forbidden:/);
  await assert.rejects(plugin.homePage(undefined), /forbidden:/);
  await plugin.homeSetAccess(owner, 'g', { page: true });
  const visitor = await plugin.homeState(guest);
  assert.deepEqual([visitor.page, visitor.granted, visitor.devices, visitor.url], [true, false, [], undefined]);
  assert.deepEqual(
    (await plugin.homePage(guest, true)).pages,
    [
      { path: 'lovelace', kind: 'lovelace' },
      { path: 'dashboard-wall', kind: 'lovelace', title: 'Планшет' },
      { path: 'logbook', kind: 'logbook' },
      { path: 'media-browser', kind: 'media-browser' },
    ],
    'the dashboards first; no settings, no profile, nothing of the administrators, no address of another shape',
  );
  await plugin.homeSetAccess(owner, 'g', { page: 'yes' });
  assert.equal((await plugin.homeState(guest)).page, false, 'only a real yes');

  // refused by the home: said, not shown as done
  refuse = true;
  await assert.rejects(plugin.homeCommand(owner, 'light.bed', 'off'), /unavailable:/);
  assert.equal((await plugin.homeState(owner)).devices!.find((device) => device.id === 'light.bed')!.active, true);
  refuse = false;

  // a lamp that does not tell its state back does not hold the page for long
  echo = false;
  const asked = Date.now();
  await plugin.homeCommand(owner, 'light.bed', 'off');
  assert.ok(Date.now() - asked < 3_000);
  echo = true;

  // a device moved to another room in VION Home stands there on the page without a restart
  registry[0].area_id = 'hall';
  tell('entity_registry_updated', { action: 'update', entity_id: 'light.bed' });
  await until(async () => (await plugin.homeState(owner)).devices!.find((device) => device.id === 'light.bed')?.room === 'hall' || (await sleep(40), false));

  // the home goes away: the last picture stays, said to be old
  for (const ws of sockets) ws.terminate();
  await until(async () => !(await plugin.homeState(owner)).connected);
  const gone = await plugin.homeState(owner);
  assert.deepEqual([gone.problem, gone.devices!.length], ['network', 3]);
  await assert.rejects(plugin.homeCommand(owner, 'light.bed', 'on'), /unavailable:/);

  // a wrong token is named as one
  await run.stop();
  storage.values.token = 'bad';
  await run.start();
  await until(async () => (await plugin.homeState(owner)).problem === 'token');
  assert.deepEqual((await plugin.homeState(owner)).devices, [], 'nothing of the old home is left under the new settings');
  storage.values.token = '';
  assert.equal((await plugin.homeState(owner)).problem, 'not_configured');
  await run.stop();

  // ---- bound to the server by a code: it says where the home is and gives a short key, nothing is entered here ----
  assert.equal((await linked.homeState(owner)).problem, 'connecting', 'the server was not asked yet');
  begin();
  await sleep(50);
  assert.equal((await linked.homeState(owner)).problem, 'not_configured', 'nothing is bound yet');

  key = 'first';
  link = { bound: true, url: host, token: key };
  told({ type: 'homeLinkChanged', data: { connected: true } });
  await until(async () => (await linked.homeState(owner)).connected);
  const bound = await linked.homeState(owner);
  assert.deepEqual([bound.linked, bound.url, bound.devices!.length], [true, undefined, 3], 'its port on the server is of no use to a person');
  assert.deepEqual([bound.page, (await linked.homePage(owner)).url], [true, host], 'the server shows it all the same');

  // the key ended and another was given: the next command goes with that one
  key = 'second';
  link = { ...link, token: key };
  await linked.homeCommand(owner, 'light.bed', 'on');

  // away: what was known stays on the page; there again: connected at once, not after the pause of the retries
  link = { ...link, token: undefined };
  for (const ws of sockets) ws.terminate();
  told({ type: 'homeLinkChanged', data: { connected: false } });
  await until(async () => !(await linked.homeState(owner)).connected);
  await sleep(700);
  assert.deepEqual([(await linked.homeState(owner)).problem, (await linked.homeState(owner)).devices!.length], ['network', 3]);
  link = { ...link, token: key };
  const back = Date.now();
  told({ type: 'homeLinkChanged', data: { connected: true } });
  await until(async () => (await linked.homeState(owner)).connected);
  assert.ok(Date.now() - back < 1_000);

  // unbound: nothing of the home is left on the page
  link = { bound: false };
  told({ type: 'homeLinkChanged', data: { connected: false } });
  await until(async () => (await linked.homeState(owner)).problem === 'not_configured');
  assert.deepEqual((await linked.homeState(owner)).devices, []);
  assert.equal((await linked.homeState(owner)).page, false);
  await assert.rejects(linked.homePage(owner), /not_found:/);

  // an address entered here comes before the bound home
  link = { bound: true, url: 'http://127.0.0.1:1', token: 'x' };
  Object.assign(linkedStorage.values, { host, token: key });
  await linked['stop']();
  await linked['start']();
  await until(async () => (await linked.homeState(owner)).connected);
  assert.deepEqual([(await linked.homeState(owner)).linked, (await linked.homeState(owner)).url], [undefined, host]);
} finally {
  await run.stop();
  await linked['stop']();
  wss.close();
  server.close();
}
console.log('home.spec: ok');
process.exit(0);
