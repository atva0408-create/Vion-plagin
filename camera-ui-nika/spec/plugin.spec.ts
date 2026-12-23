// The plugin as VION drives it, with a NIKA on a real socket (spec/fake-nika.ts), the network search fed with her
// announcement and VOICE stood in for: connecting her from the page by her code, her notices (said, silent, her own
// requests, switched off, not connected), what she asks for (read at once; more time asked of a parent who allows or
// refuses on the page or in the chat, or nobody answers; given at once in «direct»; a command switched off; wrong
// arguments; VOICE missing), «until 23:00» in the home's time zone, a restart keeping it all, she forgetting this VION,
// and disconnecting. Care: its commands answered by the core, the changing ones asked of a parent, a server from
// before care, what a care task came to know sent on to her (and to one that just connected), an alarm not said twice.
// Through the VION Home bound by a code: chosen, connected, found at a new port when the home is back.
// Run: npx tsx spec/plugin.spec.ts
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

// «until 23:00» must be read on the home's clock (VOICE's zone, Moscow below), not the server's: a machine in Moscow
// could not tell them apart
process.env.TZ = 'America/New_York';

import { FakeNika } from './fake-nika.js';
import NikaPlugin, { parseAddress } from '../src/index.js';
import { Discovery } from '../src/discovery.js';
import { SERVICE_NAME } from '../src/protocol.js';
import { ruMinutes } from '../src/texts.js';

import type { AssistantToolResult, JsonSchema, Notification } from '@camera.ui/sdk';
import type { MdnsPacket, MulticastDns } from 'multicast-dns';
import type { FakeNikaOptions } from './fake-nika.js';
import type { CareAnswer, CareRequest } from '../src/care.js';
import type { RecorderAnswer, RecorderRequest } from '../src/recorder.js';
import { COMMAND_NAMES } from '../src/commands.js';
import type { VoicePort } from '../src/commands.js';
import type { Message } from '../src/protocol.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(condition: () => boolean, what: string, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !condition() && Date.now() < end;) await sleep(10);
  assert.ok(condition(), `${what} did not come within ${ms} ms`);
}

class QuietMdns extends EventEmitter {
  query(): void {}
  destroy(): void {}
}

/** VOICE: answers its tools as it does, keeps what was asked. */
function fakeVoice() {
  const asked: { name: string; input: Record<string, unknown> }[] = [];
  const port: VoicePort = {
    async callAssistantTool(name: string, input: Record<string, unknown>): Promise<AssistantToolResult> {
      asked.push({ name, input });
      if (name === 'voice_status') {
        return {
          content: {
            cameras: [{ camera: 'Xiaomi C300', screenTime: [{ childName: 'Сыночка', enabled: true, now: 'Сыночка: Сегодня: 42 мин. Сейчас: за компьютером' }] }],
          },
        };
      }
      if (name === 'voice_report')
        return input.child === 'Никто' ? { error: 'No screen-time scenario for "Никто".' } : { content: { timezone: 'Europe/Moscow', reports: [] } };
      if (name === 'voice_extend') return { content: { done: true, camera: 'Xiaomi C300', now: 'можно ещё 60 мин' } };
      return { error: `Unknown tool ${name}` };
    },
  };
  return { port, asked };
}

/** The care of the core (care/link.ts of the server): answers as it does, keeps what was asked, tells its events. */
function fakeCare() {
  const asked: CareRequest[] = [];
  const listeners = new Set<(event: { type?: string; data?: unknown }) => void>();
  const task = { id: 'c3f1a2b4d5e6', name: 'Артёмка — Детская', child: 'Артёмка', camera: 'Детская', answers: { activity: { value: 'at_computer', label: 'за компьютером' } }, alarms: [] };
  const port = async (request: CareRequest): Promise<CareAnswer> => {
    asked.push(request);
    if (request.action === 'status') return { ok: true, data: { tasks: [task], at: '2026-11-20T15:00:00+03:00' }, text: 'Артёмка: за компьютером.' };
    if (request.action === 'look') return request.args?.child === 'Виолетта' ? { ok: false, code: 'unknown_subject', message: 'No care task looks after "Виолетта"' } : { ok: false, code: 'no_view', message: 'Too dark to see the room' };
    if (request.action === 'set') return { ok: true, data: { task }, text: 'Задача «Артёмка — Детская» создана.' };
    if (request.action === 'remove') return { ok: true, data: { id: task.id, name: task.name }, text: 'Задача «Артёмка — Детская» удалена.' };
    return { ok: true, data: {} };
  };
  return { port, asked, listeners, task, emit: (data: Record<string, unknown>) => listeners.forEach((listener) => listener({ type: 'careChanged', data })) };
}

/** The recorder of the core (nika/recorder.ts of the server): keeps what was asked. */
function fakeRecorder() {
  const asked: RecorderRequest[] = [];
  const port = async (request: RecorderRequest): Promise<RecorderAnswer> => {
    if (request.check) {
      const { automation, camera } = request.args ?? {};
      if (automation === 'полёт') return { ok: false, code: 'not_found', message: 'Какая автоматизация «полёт», непонятно. Есть: Полив.' };
      return { ok: true, data: { args: { ...request.args, ...(camera === 'дворе' ? { camera: 'Двор' } : {}) } } };
    }
    asked.push(request);
    if (request.action === 'ask') return { ok: true, data: { answer: 'Никого.' }, text: 'Никого.' };
    if (request.action === 'guard_off') return { ok: true, data: { mode: 'off' }, text: 'Охрана снята.' };
    if (request.action === 'record') return { ok: false, code: 'not_found', message: 'Какая камера «гараж», непонятно. Есть: Двор.' };
    return { ok: true, data: {}, text: 'Готово.' };
  };
  return { port, asked };
}

class TestPlugin extends NikaPlugin {
  voicePort?: VoicePort;
  protected createDiscovery(): Discovery {
    return new Discovery({ log: () => undefined, open: () => new QuietMdns() as unknown as MulticastDns });
  }
  protected async voice(): Promise<VoicePort | undefined> {
    return this.voicePort;
  }
  get search(): Discovery {
    return (this as unknown as { discovery: Discovery }).discovery;
  }
  get grantsOf(): { pending: { id: string; expiresAt: number }[]; expire(): Promise<void> } {
    return (this as unknown as { grants: { pending: { id: string; expiresAt: number }[]; expire(): Promise<void> } }).grants;
  }
}

function host(values: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const say = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  const logger = { log: say, warn: say, error: say, debug: () => {}, success: say, trace: () => {}, attention: say };
  const storage = {
    values,
    async setValue(key: string, value: unknown) {
      values[key] = value;
    },
    async setInternalValue(key: string, value: unknown) {
      values[key] = JSON.parse(JSON.stringify(value));
    },
  };
  const published: Notification[] = [];
  const voice = fakeVoice();
  const care = fakeCare();
  const recorder = fakeRecorder();
  const api = {
    on: () => api,
    notificationManager: { publish: async (n: Notification) => void published.push(n) },
    coreManager: {
      connectToPlugin: async () => undefined,
      care: care.port as typeof care.port | undefined,
      homeLink: undefined as (() => Promise<Record<string, unknown>>) | undefined,
      recorder: recorder.port as typeof recorder.port | undefined,
      onEvent: {
        subscribe(next: (event: { type?: string; data?: unknown }) => void) {
          care.listeners.add(next);
          return { unsubscribe: () => void care.listeners.delete(next) };
        },
      },
    },
  };
  const plugin = new TestPlugin(logger as never, api as never, storage as never);
  plugin.voicePort = voice.port;
  return { plugin, values, lines, published, voice, care, recorder, core: api.coreManager };
}

const field = (plugin: NikaPlugin, key: string) => plugin.storageSchema.find((schema) => schema.key === key) as JsonSchema & Record<string, any>;
const click = (plugin: NikaPlugin, key: string, values: Record<string, unknown> = {}) => field(plugin, key).onClick(values) as Promise<Record<string, any> | undefined>;
const announce = (nika: FakeNika): MdnsPacket => ({
  type: 'response',
  answers: [{ name: SERVICE_NAME, type: 'PTR', ttl: 4500, data: `Ника.${SERVICE_NAME}` }],
  additionals: [
    { name: `Ника.${SERVICE_NAME}`, type: 'SRV', ttl: 120, data: { port: nika.port, target: 'nika.local' } },
    { name: `Ника.${SERVICE_NAME}`, type: 'TXT', ttl: 120, data: [Buffer.from(`id=${nika.id}`), Buffer.from('name=Ника'), Buffer.from('room=Детская')] },
    { name: 'nika.local', type: 'A', ttl: 120, data: '127.0.0.1' },
  ],
});
const results = (nika: FakeNika) => nika.got.filter((message) => message.t === 'result');
const decided = (nika: FakeNika) => nika.got.filter((message) => message.t === 'decided');
let callId = 0;
async function call(nika: FakeNika, name: string, args: Record<string, unknown>, speaker?: string): Promise<Message> {
  const id = `c${++callId}`;
  nika.send({ t: 'call', id, name, args, ...(speaker ? { speaker } : {}) });
  await until(() => results(nika).some((message) => message.id === id), `the result of ${name}`);
  return results(nika).find((message) => message.id === id)!;
}

// ---- small parts
{
  assert.deepEqual(parseAddress(' 192.168.1.50 '), { host: '192.168.1.50', port: 8796 });
  assert.deepEqual(parseAddress('nika.local:9000'), { host: 'nika.local', port: 9000 });
  assert.equal(parseAddress('http://x'), undefined);
  assert.equal(parseAddress('1.2.3.4:70000'), undefined);
  assert.equal(parseAddress(''), undefined);
  assert.deepEqual([1, 2, 4, 5, 11, 12, 14, 21, 22, 25, 101, 111, 112, 240].map(ruMinutes), [
    '1 минута',
    '2 минуты',
    '4 минуты',
    '5 минут',
    '11 минут',
    '12 минут',
    '14 минут',
    '21 минута',
    '22 минуты',
    '25 минут',
    '101 минута',
    '111 минут',
    '112 минут',
    '240 минут',
  ]);
}

const nika = new FakeNika({ tries: 3 });
await nika.listen();
const { plugin, values, published, voice, lines } = host();
await plugin.start();
assert.ok(typeof values._vionId === 'string' && (values._vionId as string).length > 10, 'this VION has an id');
assert.match(await field(plugin, 'status').onGet(), /ещё не подключена/);

// ---- connecting from the page: she is found, says a code, a wrong one, then the right one
{
  const empty = await click(plugin, 'connect');
  assert.deepEqual(empty?.schema?.[0]?.enum, ['address'], 'nobody found: only by address');
  plugin.search.onPacket(announce(nika));
  assert.match(await field(plugin, 'status').onGet(), /Найдены в сети[\s\S]*Ника — Детская \(127\.0\.0\.1\)/);
  const first = await click(plugin, 'connect');
  assert.deepEqual(first?.schema?.[0]?.enum, [nika.id, 'address']);
  const second = await click(plugin, 'connect', { nika: nika.id });
  assert.equal(second?.schema?.[0]?.key, 'code');
  assert.match(nika.code ?? '', /^\d{6}$/, 'she said a code');
  const wrong = await click(plugin, 'connect', { code: nika.code === '000000' ? '111111' : '000000' });
  assert.equal(wrong?.toast?.type, 'error');
  assert.match(wrong?.toast?.message, /Осталось попыток: 2/);
  assert.equal(wrong?.schema?.[0]?.key, 'code', 'asked again');
  const right = await click(plugin, 'connect', { code: nika.code });
  assert.equal(right?.toast?.type, 'success');
  assert.equal(right?.schema, undefined, 'the dialog closes');
  const paired = values._paired as { id: string; token: string }[];
  assert.equal(paired.length, 1);
  assert.equal(paired[0].token, nika.tokens.get(values._vionId as string));
  await until(() => nika.online, 'the link');
  await until(() => nika.got.some((message) => message.t === 'offer'), 'the offer');
  const offer = nika.got.find((message) => message.t === 'offer') as Message & { commands: { name: string; grant: boolean }[] };
  assert.deepEqual(
    offer.commands.map((command) => [command.name, command.grant]),
    [
      ['screen_time_status', false],
      ['screen_time_report', false],
      ['screen_time_extend', true],
      ['screen_time_until', true],
      ['care_overview', false],
      ['care_status', false],
      ['care_look', false],
      ['care_report', false],
      ['care_set', true],
      ['care_remove', true],
      // the visits of the intercom (DOOR.md 5a): read by NIKA's code, they give nothing
      ['door_visits', false],
      ['door_visit', false],
      ['door_clip', false],
      // what changes something in the recorder is not offered until the administrator ticks it
      ['recorder_ask', false],
      ['recorder_guard', false],
      ['recorder_automations', false],
    ],
  );
  assert.match(await field(plugin, 'status').onGet(), /Подключены:\n• Ника — Детская: на связи с/);
}

const deviceId = `nika:${nika.id}`;

// ---- her notices
{
  assert.deepEqual(await plugin.getDevices([]), [{ id: deviceId, ownerUserId: '', name: 'Ника — Детская', active: true, metadata: { online: true, room: 'Детская' } }]);
  assert.equal((await plugin.getDevices(['u1', 'u2']))[0].ownerUserId, 'u1');
  assert.equal((await plugin.getDevice(deviceId))?.name, 'Ника — Детская');
  assert.equal(await plugin.getDevice('nika:other'), null);
  await assert.rejects(plugin.registerDevice(), /Connect NIKA/);

  const said = (await plugin.sendNotification([deviceId, 'nika:other'], {
    title: 'Сыночка не ушёл на перерыв.',
    body: 'Играет 55 мин!',
    severity: 'warn' as never,
  })) as unknown;
  assert.deepEqual(said, [
    { deviceId, ok: true },
    { deviceId: 'nika:other', ok: false, error: 'no such NIKA' },
  ]);
  const notice = nika.got.find((message) => message.t === 'notify')!;
  assert.equal(notice.text, 'Сыночка не ушёл на перерыв. Играет 55 мин');
  assert.equal(notice.severity, 'warn');

  const before = nika.got.length;
  for (const severity of [undefined, 'info' as never]) {
    const description = { title: 'Входная дверь: человек в кадре', tag: 'ai:ev-1', data: { eventId: 'ev-1', cameraId: 'door' }, severity };
    assert.deepEqual(await plugin.sendNotification([deviceId], description), [{ deviceId, ok: true }] as never);
  }
  await sleep(50);
  assert.equal(nika.got.length, before, 'a routine NVR description must not trigger speech');
  assert.deepEqual(await plugin.sendNotification([deviceId], { title: 'banner', silent: true }), [{ deviceId, ok: true }] as never);
  assert.deepEqual(await plugin.sendNotification([deviceId], { title: 'NIKA: нужно ваше разрешение', tag: 'nika:grant:x' }), [{ deviceId, ok: true }] as never);
  // the server's notices about itself (she read «Plugin Update» aloud at home, 2026-12-05): taken, not said
  for (const tag of ['system.plugin.update_available', 'system.plugin.crashed', 'system.update.available', 'system.cloud.reauth_required', 'system.backup.restore_failed']) {
    assert.deepEqual(await plugin.sendNotification([deviceId], { title: 'Plugin Update', body: 'New plugin updates available', tag }), [{ deviceId, ok: true }] as never, tag);
  }
  await sleep(50);
  assert.equal(nika.got.length, before, 'nothing said for a silent notice, her own request or a notice of the server about itself');
  // what happens at home is said: a zone rule of a camera
  assert.deepEqual(await plugin.sendNotification([deviceId], { title: 'Человек у калитки', tag: 'system.zone_rule.alert' }), [{ deviceId, ok: true }] as never);
  await until(() => nika.got.length === before + 1, 'the zone rule said');
  await plugin.sendNotification([deviceId], { title: 'Тревога', tag: 'ai:ev-alarm', severity: 'critical' as never });
  await until(() => nika.got.length === before + 2, 'critical alerts still reach NIKA');

  await plugin.updateDevice(deviceId, { active: false, name: 'Детская' });
  assert.deepEqual(await plugin.sendNotification([deviceId], { title: 'x' }), [{ deviceId, ok: false, error: 'saying notifications is off for this NIKA' }] as never);
  assert.equal((await plugin.getDevice(deviceId))?.name, 'Детская', 'renamed in Settings → Notifications');
  await plugin.updateDevice(deviceId, { active: true });
}

// ---- what she asks for: read at once
{
  const status = await call(nika, 'screen_time_status', { child: 'сыночка' });
  assert.equal(status.ok, true);
  // VOICE's own line begins with the name (seen on the bench): not said twice
  assert.equal(status.text, 'Сыночка: Сегодня: 42 мин. Сейчас: за компьютером');
  const nobody = await call(nika, 'screen_time_status', { child: 'Маша' });
  assert.deepEqual([nobody.ok, nobody.error], [false, 'В VOICE нет сценария экранного времени для этого ребёнка.']);
  const report = await call(nika, 'screen_time_report', { child: 'Сыночка', days: 2 });
  assert.equal(report.ok, true);
  assert.deepEqual(voice.asked.at(-1), { name: 'voice_report', input: { child: 'Сыночка', days: 2 } });
  const unknown = await call(nika, 'delete_everything', {});
  assert.match(String(unknown.error), /не знает команды delete_everything/);
  const bad = await call(nika, 'screen_time_extend', { child: 'Сыночка', minutes: 500 });
  assert.deepEqual([bad.ok, bad.error], [false, 'минуты: от 1 до 240']);
  const noChild = await call(nika, 'screen_time_until', { until: '23:00' });
  assert.deepEqual([noChild.ok, noChild.error], [false, 'нужно имя ребёнка']);
  const badClock = await call(nika, 'screen_time_until', { child: 'Сыночка', until: '25:00' });
  assert.deepEqual([badClock.ok, badClock.error], [false, 'время: ЧЧ:ММ, например 23:00']);
}

// ---- more time, asked of a parent: allowed on the page
{
  voice.asked.length = 0;
  published.length = 0;
  const asked = await call(nika, 'screen_time_extend', { child: 'Сыночка', minutes: 60 }, 'Папа');
  assert.equal(asked.ok, true);
  assert.equal(asked.pending, true);
  assert.equal(asked.text, 'Попросила разрешения в VION: Сыночка: ещё 60 минут. Скажу, когда ответят.');
  assert.equal(voice.asked.length, 0, 'nothing given before a parent allows it');
  assert.equal(published.length, 1);
  const notice = published[0];
  assert.equal(notice.adminOnly, true, "a child's account must not be the one that confirms");
  assert.equal(notice.severity, 'warn');
  assert.match(notice.tag ?? '', /^nika:grant:/);
  assert.equal(notice.deepLink, '/plugins/@vionvision/camera-ui-nika');
  assert.match(notice.body ?? '', /^Ника — Детская \(просит Папа\): Сыночка: ещё 60 минут\. Ответьте в VION/);
  assert.match(await field(plugin, 'pending').onGet(), /Ника — Детская \(просит Папа\): Сыночка: ещё 60 минут — ждёт ещё 10 мин\./);

  // asked twice: one request
  await call(nika, 'screen_time_extend', { child: 'Сыночка', minutes: 60 }, 'Папа');
  assert.equal(plugin.grantsOf.pending.length, 1, 'the same request asked again replaces the first');

  const step = await click(plugin, 'answer');
  const request = step?.schema?.[0]?.defaultValue as string;
  assert.ok(request);
  const done = await click(plugin, 'answer', { request, decision: 'allow' });
  assert.equal(done?.toast?.type, 'success');
  assert.deepEqual(voice.asked, [{ name: 'voice_extend', input: { child: 'Сыночка', minutes: 60 } }]);
  await until(() => decided(nika).length === 1, 'her answer');
  assert.equal(decided(nika)[0].approved, true);
  assert.equal(decided(nika)[0].text, 'Разрешили: Сыночка: ещё 60 минут. можно ещё 60 мин', 'allowed, and what VOICE says of the time now, once');
  assert.equal(plugin.grantsOf.pending.length, 0);
  assert.equal((await click(plugin, 'answer', { request, decision: 'allow' }))?.toast?.type, 'info', 'nothing waits any more');
  assert.match(await field(plugin, 'journal').onGet(), /Ника — Детская \(Папа\): Сыночка: ещё 60 минут — разрешили, на странице/);
}

// ---- refused in the chat; nobody answers
{
  voice.asked.length = 0;
  await call(nika, 'screen_time_extend', { child: 'Сыночка', skipBreak: true });
  const request = plugin.grantsOf.pending[0].id;
  const refused = await plugin.callAssistantTool('nika_answer', { request, allow: false }, {} as never);
  assert.match(String((refused.content as { told?: string }).told), /^Не разрешили: Сыночка: без следующего перерыва/);
  await until(() => decided(nika).length === 2, 'her answer');
  assert.equal(decided(nika)[1].approved, false);
  assert.equal(voice.asked.length, 0, 'nothing given');
  assert.match(String((await plugin.callAssistantTool('nika_answer', { request, allow: true }, {} as never)).error), /no such request/);

  await call(nika, 'screen_time_extend', { child: 'Сыночка', minutes: 15 });
  plugin.grantsOf.pending[0].expiresAt = Date.now() - 1;
  await plugin.grantsOf.expire();
  await until(() => decided(nika).length === 3, 'the expiry said');
  assert.equal(decided(nika)[2].approved, false);
  assert.match(String(decided(nika)[2].text), /Разрешение не пришло за 10 минут/);
  assert.equal(voice.asked.length, 0);
}

// ---- given at once in «direct», the parents told; «until» in the home's time zone
{
  values.grants = 'direct';
  voice.asked.length = 0;
  published.length = 0;
  const given = await call(nika, 'screen_time_extend', { child: 'Сыночка', minutes: 30 }, 'Мама');
  assert.equal(given.ok, true);
  assert.equal(given.pending, undefined);
  assert.equal(given.text, 'Готово: Сыночка: ещё 30 минут. можно ещё 60 мин');
  assert.deepEqual(voice.asked, [{ name: 'voice_extend', input: { child: 'Сыночка', minutes: 30 } }]);
  assert.equal(published.length, 1);
  assert.equal(published[0].severity, 'info');
  assert.match(published[0].tag ?? '', /^nika:done:/);
  assert.match(published[0].body ?? '', /\(попросил Мама\)/);

  voice.asked.length = 0;
  const inMoscow = (ms: number) =>
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
  const until90 = await call(nika, 'screen_time_until', { child: 'Сыночка', until: inMoscow(Date.now() + 90 * 60_000) });
  assert.equal(until90.ok, true);
  const extend = voice.asked.find((asked) => asked.name === 'voice_extend')!;
  assert.ok([89, 90].includes(extend.input.minutes as number), `90 minutes in Moscow time, got ${String(extend.input.minutes)}`);
  const past = await call(nika, 'screen_time_until', { child: 'Сыночка', until: inMoscow(Date.now() - 10 * 60_000) });
  assert.deepEqual([past.ok, past.error], [false, 'это время уже наступило']);
  const far = await call(nika, 'screen_time_until', { child: 'Сыночка', until: inMoscow(Date.now() + 6 * 60 * 60_000) });
  assert.deepEqual([far.ok, far.error], [false, 'не больше 4 часов от текущего времени']);
  const noScenario = await call(nika, 'screen_time_until', { child: 'Никто', until: '23:00' });
  assert.deepEqual([noScenario.ok, noScenario.error], [false, 'No screen-time scenario for "Никто".']);
  values.grants = 'confirm';
}

// ---- a command switched off; VOICE missing
{
  values.commands = ['screen_time_status'];
  const off = await call(nika, 'screen_time_extend', { child: 'Сыночка', minutes: 10 });
  assert.deepEqual([off.ok, off.error], [false, 'Эта команда выключена для NIKA в VION.']);
  const offers = () => nika.got.filter((message) => message.t === 'offer');
  const count = offers().length;
  await field(plugin, 'commands').onSet(values.commands, undefined);
  await until(() => offers().length === count + 1, 'the new offer');
  assert.deepEqual(
    (offers().at(-1) as Message & { commands: { name: string }[] }).commands.map((command) => command.name),
    ['screen_time_status'],
  );
  delete values.commands;

  plugin.voicePort = undefined;
  const missing = await call(nika, 'screen_time_status', {});
  assert.match(String(missing.error), /VOICE в VION не установлено или не запущено/);
  plugin.voicePort = voice.port;
}

// ---- the assistant: status, settings, say
{
  const status = (await plugin.callAssistantTool('nika_status', {}, {} as never)).content as Record<string, any>;
  assert.equal(status.connected[0].online, true);
  assert.equal(status.grants, 'confirm');
  const settings = await plugin.callAssistantTool('nika_settings', { grants: 'sometimes' }, {} as never);
  assert.match(String(settings.error), /grants: confirm or direct/);
  await plugin.callAssistantTool('nika_settings', { grants: 'direct', commands: ['screen_time_status', 'screen_time_extend'] }, {} as never);
  assert.equal(values.grants, 'direct');
  assert.deepEqual(values.commands, ['screen_time_status', 'screen_time_extend']);
  delete values.commands;
  values.grants = 'confirm';
  const said = await plugin.callAssistantTool('nika_say', { text: 'Ужин готов' }, {} as never);
  assert.equal((said.content as { said?: boolean }).said, true);
  assert.ok(nika.got.some((message) => message.t === 'say' && message.text === 'Ужин готов'));
}

// ---- the door checks of the page: nothing to check while she gives no model or voice; then her answer and her voice
{
  const noModel = await click(plugin, 'askModel');
  assert.equal(noModel?.toast?.type, 'error');
  assert.match(noModel?.toast?.message, /не отдаёт свою модель/);
  assert.match((await click(plugin, 'tryVoice'))?.toast?.message, /не отдаёт свой голос/);
  // she comes back serving the door: her hello says so on the next connection
  const options = (nika as unknown as { options: FakeNikaOptions }).options;
  options.serves = ['llm', 'tts'];
  options.llm = { name: 'gpt-6-luna', vision: false, toolCalling: false, structuredOutput: true, contextTokens: 8000 };
  options.door = {
    llm: () => [{ t: 'ack', ok: true, text: '{"say": "Оставьте у двери, пожалуйста"}' }],
    tts: () => [{ t: 'tts_audio', seq: 0, data: Buffer.alloc(16_000).toString('base64') }, { t: 'ack', ok: true, samples: 8_000 }],
  };
  nika.drop();
  await until(() => !nika.online, 'the connection dropped');
  await until(() => nika.online, 'her connection with the door', 8_000);
  const form = await click(plugin, 'askModel');
  assert.deepEqual(
    form?.schema?.map((f: { key: string }) => f.key),
    ['nika', 'question'],
  );
  const asked = await click(plugin, 'askModel', { nika: nika.id, question: 'Я курьер, куда положить?' });
  assert.equal(asked?.toast?.type, 'success', asked?.toast?.message);
  assert.match(asked?.toast?.message, /^Модель Ника — Детская ответила за \d+ мс: Оставьте у двери, пожалуйста$/);
  const llm = nika.got.find((message) => message.t === 'llm') as Message & { messages: { content: { text: string }[] }[]; outputSchema: unknown };
  assert.equal(llm.messages[0].content[0].text, 'Я курьер, куда положить?');
  assert.ok(llm.outputSchema, 'asked as the door agent asks: for {"say"}');
  options.door.llm = () => [{ t: 'ack', ok: false, reason: 'busy', message: 'говорю в комнате' }];
  const busy = await click(plugin, 'askModel', { question: 'Есть кто дома?' });
  assert.equal(busy?.toast?.type, 'error');
  assert.match(busy?.toast?.message, /^Модель Ника — Детская не ответила: .*busy: говорю в комнате$/);
  const voiced = await click(plugin, 'tryVoice', { phrase: 'Минуту, сейчас подойдут' });
  assert.equal(voiced?.toast?.type, 'success', voiced?.toast?.message);
  assert.match(voiced?.toast?.message, /^Ника — Детская синтезировала 1\.0 с голоса за \d+ мс \(8 кГц\)$/);
  const tts = nika.got.find((message) => message.t === 'tts');
  assert.deepEqual([tts?.text, tts?.rate, tts?.purpose], ['Минуту, сейчас подойдут', 8000, 'door']);

  // what the intercom calls over the plugins' RPC (its src/index.ts): her voice as PCM, the ring for the house
  assert.deepEqual(plugin.nikaVoice(), { available: true, name: 'Детская' });
  const spoken = await plugin.nikaSpeak({ text: 'Здравствуйте', language: 'ru', rate: 8000, purpose: 'door' });
  assert.equal(spoken.ok, true);
  assert.ok(spoken.ok && spoken.rate === 8000 && spoken.pcm instanceof Uint8Array && spoken.pcm.length === 16_000, 'PCM s16le: 8000 samples');
  options.door.tts = () => [{ t: 'ack', ok: false, reason: 'busy' }];
  assert.deepEqual(await plugin.nikaSpeak({ text: 'Минуту', language: 'ru', rate: 8000, purpose: 'door' }), { ok: false, reason: 'Ника: busy' });
  const ring = { kind: 'ring' as const, visit: 'v1', panel: { id: 'p1', name: 'Калитка' }, camera: { id: 'c1', name: 'Калитка', streams: { main: 'cui_калитка_main' } } };
  assert.deepEqual(plugin.nikaDoor({ ...ring, snapshot: { mimeType: 'image/jpeg', data: Uint8Array.of(255, 216, 255) } }), { sent: 1 });
  await until(() => nika.got.some((message) => message.t === 'door' && message.visit === 'v1'), 'the ring');
  const told = nika.got.find((message) => message.t === 'door' && message.visit === 'v1') as Message & { snapshot?: { data: string }; camera?: unknown };
  assert.equal(told.snapshot?.data, Buffer.from([255, 216, 255]).toString('base64'));
  assert.deepEqual(told.camera, ring.camera);
  assert.deepEqual(plugin.nikaDoor({ ...ring, visit: 'v2', snapshot: { mimeType: 'image/jpeg', data: new Uint8Array(200 * 1024) } }), { sent: 1 });
  await until(() => nika.got.some((message) => message.t === 'door' && message.visit === 'v2'), 'the ring without its snapshot');
  assert.equal((nika.got.find((message) => message.visit === 'v2') as Message).snapshot, undefined);
  assert.ok(lines.some((line) => /Калитка goes to NIKA without its snapshot: the snapshot is 200 KB/.test(line)), 'said why');
}

// ---- «What NIKA may ask VION» saved by an older plugin: a command that only reads is added, one that gives waits
{
  const { plugin, values, lines } = host({ commands: ['screen_time_status', 'screen_time_report', 'screen_time_extend', 'screen_time_until'] });
  await plugin.start();
  assert.deepEqual(values.commands, [
    'screen_time_status',
    'screen_time_report',
    'screen_time_extend',
    'screen_time_until',
    'care_overview',
    'care_status',
    'care_look',
    'care_report',
    'door_visits',
    'door_visit',
    'door_clip',
    'recorder_ask',
    'recorder_guard',
    'recorder_automations',
  ]);
  assert.ok(lines.some((line) => line.includes('new commands') && line.includes('door_visits')), 'said in the log');
  assert.deepEqual(values._commandsKnown, COMMAND_NAMES);
  // a parent turns one off: it stays off when the plugin starts again
  values.commands = (values.commands as string[]).filter((name) => name !== 'door_clip');
  plugin.stop();
  const again = host({ ...values });
  await again.plugin.start();
  assert.ok(!(again.values.commands as string[]).includes('door_clip'), 'turned off stays off');
  assert.ok(!(again.values.commands as string[]).includes('care_set'), 'one that gives is not added');
  again.plugin.stop();
  // nothing saved: every command, as before
  const fresh = host();
  await fresh.plugin.start();
  assert.equal(fresh.values.commands, undefined);
  fresh.plugin.stop();
}

// ---- a restart keeps NIKA, the journal and what waits
{
  await call(nika, 'screen_time_extend', { child: 'Сыночка', minutes: 5 });
  plugin.stop();
  await until(() => !nika.online, 'the link closed');
  const again = host(values);
  await again.plugin.start();
  again.plugin.search.onPacket(announce(nika));
  await until(() => nika.online, 'the link after the restart', 8_000);
  assert.equal(again.plugin.grantsOf.pending.length, 1, 'the request still waits');
  assert.match(await field(again.plugin, 'journal').onGet(), /спросила родителей/);

  // ---- disconnecting: she forgets the key too
  const step = await click(again.plugin, 'disconnect');
  assert.equal(step?.schema?.[0]?.defaultValue, nika.id);
  const done = await click(again.plugin, 'disconnect', { nika: nika.id });
  assert.equal(done?.toast?.type, 'success');
  await until(() => nika.tokens.size === 0, 'she forgot the key');
  assert.deepEqual(values._paired, []);
  assert.equal(again.plugin.grantsOf.pending.length, 0, 'her requests go with her');
  again.plugin.stop();
}

// ---- she forgot this VION on her side: taken off the list, said in the log
{
  const forgetful = new FakeNika({ id: 'nika-reset' });
  await forgetful.listen();
  const values2: Record<string, unknown> = {
    _vionId: 'v2',
    _paired: [{ id: 'nika-reset', name: 'Ника', room: 'Кухня', token: 'f'.repeat(64), host: '127.0.0.1', port: forgetful.port, manual: true, speaks: true, pairedAt: 1 }],
  };
  const { plugin: third, lines: thirdLines } = host(values2);
  await third.start();
  await until(() => (values2._paired as unknown[]).length === 0, 'taken off');
  assert.ok(thirdLines.some((line) => /no longer knows this VION/.test(line)));
  third.stop();
  await forgetful.close();
}

// ---- the recorder: read at once; what changes something only when it is ticked, the guard off only by a person
{
  const token = 'd'.repeat(64);
  const voiceOf = new FakeNika({ id: 'nika-rec', tokens: new Map([['v4', token]]) });
  await voiceOf.listen();
  const {
    plugin: fifth,
    values: values4,
    published: told,
    recorder,
    core,
  } = host({
    _vionId: 'v4',
    _paired: [{ id: 'nika-rec', name: 'Ника', room: 'Кухня', token, host: '127.0.0.1', port: voiceOf.port, manual: true, speaks: true, pairedAt: 1 }],
  });
  await fifth.start();
  await until(() => voiceOf.online, 'the link');

  const answer = await call(voiceOf, 'recorder_ask', { question: ' Кто приходил? ' });
  assert.deepEqual([answer.ok, answer.text], [true, 'Никого.']);
  assert.deepEqual(recorder.asked, [{ action: 'ask', args: { question: 'Кто приходил?' }, language: 'ru', timezone: 'Europe/Moscow' }]);
  assert.equal((await call(voiceOf, 'recorder_ask', {})).error, 'Нужен вопрос.');

  // not ticked: she cannot, not even with a parent's word
  for (const name of ['recorder_guard_on', 'recorder_guard_off', 'recorder_record', 'recorder_quiet', 'recorder_run'])
    assert.equal((await call(voiceOf, name, { camera: 'Двор', automation: 'Полив' })).error, 'Эта команда выключена для NIKA в VION.', name);
  assert.equal(recorder.asked.length, 1);

  values4.commands = ['recorder_guard_on', 'recorder_guard_off', 'recorder_record', 'recorder_quiet', 'recorder_run'];
  assert.equal((await call(voiceOf, 'recorder_guard_on', { mode: 'night' })).ok, true);
  const record = await call(voiceOf, 'recorder_record', { camera: 'гараж', minutes: 10 });
  assert.deepEqual([record.ok, record.code, record.error], [false, 'not_found', 'Какая камера «гараж», непонятно. Есть: Двор.']);
  assert.equal((await call(voiceOf, 'recorder_record', { camera: 'Двор', minutes: 999 })).error, 'Время от 1 до 120 минут.');
  assert.deepEqual(recorder.asked.slice(1).map(({ action, args }) => [action, args]), [
    ['guard_on', { mode: 'night' }],
    ['record', { camera: 'гараж', minutes: 10 }],
  ]);

  // «direct» gives the others at once; the guard still goes off by a person only
  values4.grants = 'direct';
  const quiet = await call(voiceOf, 'recorder_quiet', { minutes: 30 });
  assert.deepEqual([quiet.ok, quiet.pending], [true, undefined]);
  const before = recorder.asked.length;
  const off = await call(voiceOf, 'recorder_guard_off', {}, 'Незнакомец');
  assert.deepEqual([off.ok, off.pending], [true, true]);
  assert.equal(recorder.asked.length, before, 'the guard is still on');
  assert.match(told.at(-1)?.body ?? '', /просит Незнакомец\): снять дом с охраны\. Ответьте в VION/);
  await click(fifth, 'answer', { request: fifth.grantsOf.pending[0].id, decision: 'refuse' });
  assert.equal(recorder.asked.length, before, 'refused: still on');
  await call(voiceOf, 'recorder_guard_off', {});
  await click(fifth, 'answer', { request: fifth.grantsOf.pending[0].id, decision: 'allow' });
  assert.deepEqual(recorder.asked.slice(before).map(({ action }) => action), ['guard_off']);
  await until(() => decided(voiceOf).length === 2, 'the decisions');
  assert.deepEqual(decided(voiceOf).map(({ approved, text }) => [approved, text]), [
    [false, 'Не разрешили: снять дом с охраны.'],
    [true, 'Разрешили: снять дом с охраны.'],
  ]);

  // what a person reads before they allow it says it whole
  values4.grants = 'confirm';
  for (const [name, args, said] of [
    ['recorder_quiet', { camera: 'дворе', minutes: 120 }, 'выключить уведомления камеры «Двор», время: 120 минут'],
    ['recorder_quiet', { on: true }, 'включить уведомления всех камер'],
    ['recorder_run', { automation: 'Полив' }, 'запустить автоматизацию «Полив»'],
  ] as const) {
    await call(voiceOf, name, args);
    assert.ok(told.at(-1)?.body?.includes(said), `${told.at(-1)?.body} says ${said}`);
  }
  // nobody is asked to allow what VION does not have
  const [asks, waiting] = [told.length, fifth.grantsOf.pending.length];
  const none = await call(voiceOf, 'recorder_run', { automation: 'полёт' });
  assert.deepEqual([none.ok, none.pending, none.code, none.error], [false, undefined, 'not_found', 'Какая автоматизация «полёт», непонятно. Есть: Полив.']);
  assert.deepEqual([told.length, fifth.grantsOf.pending.length], [asks, waiting]);

  // a server from before the recorder's commands
  core.recorder = undefined;
  assert.deepEqual([(await call(voiceOf, 'recorder_guard_off', {})).code, told.length], ['unavailable', asks]);
  const old = await call(voiceOf, 'recorder_guard_on', {});
  assert.deepEqual([old.ok, old.code], [false, 'unavailable']);
  assert.match(String(old.error), /его нужно обновить/);
  fifth.stop();
  await voiceOf.close();
}

// ---- care: read and looked at once; made and deleted only with a parent; a server from before care; the events
{
  const token = 'c'.repeat(64);
  const carer = new FakeNika({ id: 'nika-care', tokens: new Map([['v3', token]]) });
  await carer.listen();
  const values3: Record<string, unknown> = {
    _vionId: 'v3',
    _paired: [{ id: 'nika-care', name: 'Ника', room: 'Детская', token, host: '127.0.0.1', port: carer.port, manual: true, speaks: true, pairedAt: 1 }],
  };
  const { plugin: fourth, published: told, care, core } = host(values3);
  await fourth.start();
  await until(() => carer.online, 'the link');
  const cares = () => carer.got.filter((message) => message.t === 'care');
  // she just connected: what every care task knows comes to her, once
  await until(() => cares().length === 1, 'the care tasks');
  assert.deepEqual(cares(), [{ t: 'care', kind: 'snapshot', at: '2026-11-20T15:00:00+03:00', task: care.task }]);

  const status = await call(carer, 'care_status', { child: 'Артёмка' });
  assert.deepEqual([status.ok, status.text], [true, 'Артёмка: за компьютером.']);
  assert.deepEqual((status.data as { tasks: unknown[] }).tasks, [care.task]);
  assert.deepEqual(care.asked[care.asked.length - 1], { action: 'status', args: { child: 'Артёмка' }, language: 'ru' });
  // what is wrong comes as a code a scenario can act on, with the words of VION
  const dark = await call(carer, 'care_look', { task: care.task.id, questions: ['in_bed'] });
  assert.deepEqual([dark.ok, dark.code, dark.error], [false, 'no_view', 'Too dark to see the room']);
  assert.equal((await call(carer, 'care_look', { child: 'Виолетта' })).code, 'unknown_subject');

  // a task is made with the word of a parent: asked, the parents told, then done as it was asked
  const before = care.asked.length;
  const wanted = { child: 'Артёмка', camera: 'Детская', questions: ['activity'], windows: [{ from: '14:00', to: '21:30', everySeconds: 120 }] };
  const made = await call(carer, 'care_set', wanted, 'Папа');
  assert.deepEqual([made.ok, made.pending], [true, true]);
  assert.match(String(made.text), /присмотр за Артёмка по камере «Детская»/);
  assert.equal(care.asked.length, before, 'nothing is set before a parent allows it');
  assert.equal(told.length, 1);
  assert.match(told[0].body ?? '', /^Ника — Детская \(просит Папа\): присмотр за Артёмка по камере «Детская»\. Ответьте в VION/);
  const [pending] = fourth.grantsOf.pending;
  assert.equal((await click(fourth, 'answer', { request: pending.id, decision: 'allow' }))?.toast?.type, 'success');
  assert.deepEqual(care.asked.slice(before), [{ action: 'set', args: wanted, language: 'ru' }]);
  await until(() => decided(carer).length === 1, 'the decision');
  // the decision brings the task that was made: she does not look for it by its name
  assert.deepEqual(decided(carer)[0], { t: 'decided', request: pending.id, approved: true, text: 'Разрешили: присмотр за Артёмка по камере «Детская».', data: { task: care.task } });
  // what cannot be asked of a parent at all is refused before anybody is asked
  assert.match(String((await call(carer, 'care_set', { child: 'Артёмка' })).error), /имя ребёнка и камера/);
  assert.match(String((await call(carer, 'care_remove', {})).error), /назвать задачу/);
  assert.equal(fourth.grantsOf.pending.length, 0);
  // switched off and deleted: each asked in its own words, and nothing done when the parent refuses
  assert.match(String((await call(carer, 'care_set', { task: 'Артёмка — Детская', enabled: false })).text), /выключить присмотр «Артёмка — Детская»/);
  assert.match(String((await call(carer, 'care_set', { task: 'Артёмка — Детская', windows: [] })).text), /изменить присмотр «Артёмка — Детская»/);
  assert.match(String((await call(carer, 'care_remove', { task: 'Артёмка — Детская' })).text), /удалить присмотр «Артёмка — Детская»/);
  for (const waiting of [...fourth.grantsOf.pending]) await click(fourth, 'answer', { request: waiting.id, decision: 'refuse' });
  await until(() => decided(carer).length === 4, 'the refusals');
  assert.equal(care.asked.length, before + 1, 'refused: nothing changed');

  // what a task came to know goes on to her as it came, as a `care` message; other events of the core are not hers
  const alarm = { kind: 'alarm', at: '2026-11-20T16:00:00+03:00', task: care.task, alarm: { id: 'a1', text: 'Артёмка больше часа за компьютером', level: 'warn', question: 'activity', value: 'at_computer', minutes: 61 } };
  care.emit(alarm);
  care.listeners.forEach((listener) => listener({ type: 'pluginStatusChanged', data: { pluginName: 'x', running: true } }));
  await until(() => cares().length === 2, 'the alarm');
  await sleep(100);
  assert.deepEqual(cares().slice(1), [{ t: 'care', ...alarm }]);
  // the notice of VION of that alarm is not said as well: she has it already, with what her scenario needs
  assert.deepEqual(await fourth.sendNotification(['nika:nika-care', 'nika:other'], { title: care.task.name, body: alarm.alarm.text, tag: `care:${care.task.id}:a1:1795000000` }), [
    { deviceId: 'nika:nika-care', ok: true },
    { deviceId: 'nika:other', ok: false, error: 'NIKA is not connected' },
  ]);
  // nor the intercom's ring: the door event `ring` reached her and she announces it herself
  const ring = { title: 'Звонок: Вызывная панель', body: 'Незнакомый посетитель', tag: 'intercom:c1', data: { kind: 'intercom.call', callId: 'c1' } };
  assert.deepEqual(await fourth.sendNotification(['nika:nika-care', 'nika:other'], ring), [
    { deviceId: 'nika:nika-care', ok: true },
    { deviceId: 'nika:other', ok: false, error: 'NIKA is not connected' },
  ]);
  await sleep(100);
  assert.equal(carer.got.filter((message) => message.t === 'notify').length, 0);
  // another notice is said as before, one of the intercom's own too (a panel offline: no door event says it)
  await fourth.sendNotification(['nika:nika-care'], { title: 'Вызывная панель не отвечает', tag: 'intercom-offline:p1', data: { kind: 'intercom.offline' } });
  await until(() => carer.got.some((message) => message.t === 'notify'), 'the intercom notice said');
  carer.got.length = 0;
  await fourth.sendNotification(['nika:nika-care'], { title: 'Кто-то у двери' });
  await until(() => carer.got.some((message) => message.t === 'notify'), 'a notice said');

  // a VION server from before care: the command says the server has to be updated
  core.care = undefined;
  const old = await call(carer, 'care_status', {});
  assert.deepEqual([old.ok, old.code], [false, 'model_unavailable']);
  assert.match(String(old.error), /нужно обновить/);
  // stopped: the events of the core are let go
  fourth.stop();
  assert.equal(care.listeners.size, 0);
  await carer.close();
}

// ---- in the VION Home bound to the server by a code: another network, her address is a port on the server that changes
{
  const far = new FakeNika({ id: 'nika-far' });
  await far.listen();
  const { plugin: fifth, values: kept, core, care } = host();
  const tellLink = (connected: boolean) => care.listeners.forEach((listener) => listener({ type: 'homeLinkChanged', data: { connected } }));
  let link: Record<string, unknown> = { bound: false };
  core.homeLink = async () => link;
  await fifth.start();
  assert.deepEqual((await click(fifth, 'connect'))?.schema?.[0]?.enum, ['address'], 'no home is bound');
  link = { bound: true, connected: true };
  assert.deepEqual((await click(fifth, 'connect'))?.schema?.[0]?.enum, ['address'], 'a home without NIKA');
  link = { bound: true, connected: true, nika: { host: '127.0.0.1', port: far.port } };
  const form = await click(fifth, 'connect');
  assert.deepEqual([form?.schema?.[0]?.enum, form?.schema?.[0]?.defaultValue], [['home', 'address'], 'home']);
  assert.equal((await click(fifth, 'connect', { nika: 'home' }))?.schema?.[0]?.key, 'code');
  assert.equal((await click(fifth, 'connect', { code: far.code }))?.toast?.type, 'success');
  await until(() => far.online, 'the link through the home');
  assert.match(await field(fifth, 'status').onGet(), /через VION Home/);
  assert.equal((kept._paired as { viaHome?: boolean }[])[0].viaHome, true);

  // the home left and came back, the server gave it another port: she is found there at once
  const { port } = far;
  link = { ...link, connected: false };
  await far.close();
  await until(() => !far.online, 'the link gone');
  assert.equal((await click(fifth, 'connect', { nika: 'home' }))?.toast?.type, 'error', 'said, not tried');
  const moved = new FakeNika({ id: 'nika-far', tokens: far.tokens });
  await moved.listen();
  assert.notEqual(moved.port, port);
  await sleep(200);
  link = { bound: true, connected: true, nika: { host: '127.0.0.1', port: moved.port } };
  tellLink(true);
  await until(() => moved.online, 'her at the new port', 1_500);
  fifth.stop();
  await moved.close();
}

assert.ok(!lines.some((line) => line.includes(String(values._vionId)) && /[0-9a-f]{64}/.test(line)), 'no token in a log line');
await nika.close();
console.log('plugin: ok');
process.exit(0);
