// Gates: what VION may send and what it may say of them. A car of the household opens the gate once an arrival, a parked
// one never; one button never closes on a car; a gate without a contact is not called closed; only people close; the log
// says who opened, who did it without VION, and for how long; guest passes for cars; the checks of what an owner sets up.
// Run: npx tsx spec/gate.spec.ts
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { GarageState, LockState } from '@camera.ui/sdk';

import { FakeClock, flush, runTests, test } from '../../packages/vion-speech/spec/helpers.js';
import { DoorWorks } from '../src/door-works.js';
import { Intercom } from '../src/intercom.js';
import { checkCodeRequest, checkPanel } from '../src/inputs.js';
import { contactOf, mayGoClose, mayGoOpen, positionOf } from '../src/passage.js';
import { carsOf } from '../src/presence.js';
import { Store } from '../src/store.js';
import { callTool } from '../src/tools.js';

import type { AssistantToolContext, Notification } from '@camera.ui/sdk';
import type { Actor } from '../src/access.js';
import type { DoorSensor } from '../src/door-works.js';
import type { DoorResult, IntercomHost, PlateSeen } from '../src/intercom.js';
import type { PanelWorld } from '../src/inputs.js';
import type { DoorFacts } from '../src/passage.js';
import type { Panel, PanelDoor, Person } from '../src/types.js';

const NOW = Date.UTC(2026, 9, 13, 11, 5); // Tuesday 14:05 in Moscow
const MINUTE = 60_000;
const admin: Actor = { userId: 'admin', role: 'admin', name: 'Анна' };
const guest: Actor = { userId: 'u2', role: 'user' };

const WICKET: PanelDoor = { id: 'wicket', name: 'Калитка', via: { kind: 'lock', sensorId: 'lock1' }, relockSeconds: 5, kind: 'wicket' };
/** One button: the pulse that opens also stops and closes. */
const ONE_BUTTON: PanelDoor = {
  id: 'gate',
  name: 'Ворота',
  via: { kind: 'switch', sensorId: 'relay', pulseSeconds: 1 },
  relockSeconds: 5,
  kind: 'gate',
  contactSensorId: 'reed',
  closing: 'same',
  travelSeconds: 20,
};
const TWO_BUTTONS: PanelDoor = { ...ONE_BUTTON, closing: 'separate', closeVia: { kind: 'switch', sensorId: 'relay2', pulseSeconds: 1 } };
/** An impulse to open, closes by itself, nothing tells its state. */
const BLIND: PanelDoor = { id: 'gate', name: 'Ворота', via: { kind: 'switch', sensorId: 'relay', pulseSeconds: 1 }, relockSeconds: 5, kind: 'gate' };

const masha = (over: Partial<Person> = {}): Person => ({
  id: 'p1',
  name: 'Маша',
  role: 'family',
  faceNames: [],
  plates: ['A001AA77'],
  access: [{ doors: ['gate', 'wicket'], days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '00:00', to: '00:00' }],
  openWithoutRing: false,
  notifyOnArrival: [],
  ...over,
});

class World {
  clock = new FakeClock(NOW);
  dir = mkdtempSync(join(tmpdir(), 'gate-'));
  store = new Store(join(this.dir, 'intercom.db'));
  published: Notification[] = [];
  /** what went to the hardware */
  sent: string[] = [];
  facts: DoorFacts = {};
  seen = false;
  result: DoorResult = { result: 'sent' };
  private send = async (what: string, door: PanelDoor): Promise<DoorResult> => {
    this.sent.push(`${what} ${door.id}`);
    return this.result;
  };
  intercom = new Intercom({
    clock: this.clock,
    store: this.store,
    dataDir: this.dir,
    pluginVersion: '0.4.0',
    port: () => ({
      snapshot: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      speakProblem: () => 'no speaker',
      sound: () => {
        throw new Error('no sound');
      },
      open: (door) => this.send('open', door),
      close: (door) => this.send('close', door),
      stop: (door) => this.send('stop', door),
      door: (door) => (door.id === 'gate' ? this.facts : {}),
      inView: () => this.seen,
      personSeen: () => this.seen,
    }),
    publish: async (notification) => void this.published.push(notification),
    nvr: async () => undefined,
    announce: async () => undefined,
    ask: () => undefined,
    saveVoicemail: async () => undefined,
    panelsChanged: () => undefined,
    panelWorld: () => world,
    timeZone: () => 'Europe/Moscow',
    log: () => undefined,
    warn: () => undefined,
  } satisfies IntercomHost);

  constructor(panel: Partial<Panel> = {}) {
    this.store.savePanel({
      id: 'yard',
      name: 'Двор',
      cameraId: 'cam1',
      doorbellSensorIds: [],
      doors: [WICKET, ONE_BUTTON],
      callUserIds: 'all',
      ringMode: 'together',
      orderFirstSeconds: 15,
      openUserIds: [],
      openByPlate: true,
      enabled: true,
      ...panel,
    });
  }

  async pass(ms: number): Promise<void> {
    await this.clock.advance(ms);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await flush(20);
  }

  /** the contact of the gate */
  async contact(open: boolean): Promise<void> {
    this.facts = { contactOpen: open };
    this.intercom.doorChanged('yard', 'gate');
    await flush(20);
  }

  /** the camera reads the plate every two seconds for a while */
  async car(over: Partial<PlateSeen> = {}, seconds = 6): Promise<void> {
    for (let s = 0; s < seconds; s += 2) {
      this.intercom.sighting('cam1', [], [{ plate: 'А001АА77', score: 0.9, ...over }]);
      await this.pass(2_000);
    }
  }

  position(id = 'gate'): unknown {
    const panels = this.intercom.intercomState(admin).panels as { doors: { id: string; position: string }[] }[];
    return panels[0].doors.find((d) => d.id === id)?.position;
  }

  titles(): string[] {
    return this.published.map((n) => n.title);
  }
}

const world: PanelWorld = {
  cameras: [{ id: 'cam1', name: 'Въезд' }],
  sensors: [
    { id: 'bell', type: 'doorbell', name: 'Звонок' },
    { id: 'lock1', type: 'lock', name: 'Замок' },
    { id: 'relay', type: 'switch', name: 'Реле 1' },
    { id: 'relay2', type: 'switch', name: 'Реле 2' },
    { id: 'reed', type: 'contact', name: 'Геркон' },
    { id: 'cover', type: 'garage', name: 'Ворота дома' },
  ],
  profile: () => undefined,
};

// ---- a car at the gate ----

test('a car of the household opens the gate once, the gate and not the wicket, and the visit keeps its picture', async () => {
  const w = new World();
  await w.contact(false);
  w.store.savePerson(masha());
  await w.car();
  assert.deepEqual(w.sent, ['open gate']);
  await w.contact(true);
  await w.car({}, 30);
  assert.deepEqual(w.sent, ['open gate'], 'the same arrival does not open it twice');
  const [visit] = w.store.queryVisits({}).visits;
  assert.equal(visit.trigger, 'plate');
  assert.equal(visit.outcome, 'opened');
  assert.equal(visit.title, 'Двор: въезд — A001AA77 (Маша)');
  assert.equal(visit.snapshots.length, 1);
});

test('a car parked in the picture opens nothing, however long and however often it is read', async () => {
  const w = new World({ doors: [BLIND] });
  w.store.savePerson(masha());
  for (let i = 0; i < 6; i++) {
    await w.car({ moving: false }, 10);
    await w.pass(3 * MINUTE);
  }
  assert.deepEqual(w.sent, []);
});

test('a car that came, went in and comes again opens the gate again', async () => {
  const w = new World({ doors: [BLIND] });
  w.store.savePerson(masha());
  await w.car();
  await w.pass(2 * MINUTE);
  await w.car();
  assert.deepEqual(w.sent, ['open gate', 'open gate']);
});

test('a plate read once opens nothing; a car outside the zone of the gate waits until it drives in', async () => {
  const w = new World({ doors: [BLIND], plateZone: 'Въезд' });
  w.store.savePerson(masha());
  await w.car({ zones: ['Улица'] }, 10);
  assert.deepEqual(w.sent, []);
  await w.car({ zones: ['Улица', 'Въезд'] }, 2);
  assert.deepEqual(w.sent, ['open gate']);
  const once = new World({ doors: [BLIND] });
  once.store.savePerson(masha());
  await once.car({}, 2);
  assert.deepEqual(once.sent, []);
});

test('an opening that failed is tried again while the car waits, in one visit', async () => {
  const w = new World({ doors: [BLIND] });
  w.store.savePerson(masha());
  w.result = { result: 'failed', error: 'offline' };
  await w.car({}, 10);
  assert.deepEqual(w.sent, ['open gate'], 'not with every reading');
  w.result = { result: 'sent' };
  await w.car({}, 12);
  assert.deepEqual(w.sent, ['open gate', 'open gate']);
  const { visits } = w.store.queryVisits({});
  assert.equal(visits.length, 1);
  assert.deepEqual(
    visits[0].actions.map((a) => a.result),
    ['failed', 'sent'],
  );
});

test("the owner's car gets in while a courier rings at the wicket; a parked car does not make the courier its owner", async () => {
  const w = new World({ doors: [WICKET, BLIND] });
  w.store.savePerson(masha({ openWithoutRing: true }));
  await w.car({ moving: false }, 10);
  w.intercom.press('yard');
  await w.pass(1_000);
  assert.deepEqual(w.sent, [], 'the parked car of the family lets nobody in');
  await w.car();
  assert.deepEqual(w.sent, ['open gate']);
});

test('without access now, and for a blocked person, the gate stays shut; the household may be told of the car', async () => {
  const quiet = new World({ doors: [BLIND] });
  await quiet.car();
  assert.deepEqual(quiet.titles(), []);
  const w = new World({ doors: [BLIND], unknownCars: true });
  w.store.savePerson(masha({ role: 'blocked', access: [] }));
  await w.car({}, 20);
  await w.car({ plate: 'В777ВВ99' }, 6);
  assert.deepEqual(w.sent, []);
  assert.deepEqual(w.titles(), ['Двор: машина у въезда — A001AA77 (Маша)', 'Двор: машина у въезда — B777BB99'], 'once an arrival');
  assert.ok(w.published[0].thumbnail?.length);
});

test('a guest pass for a car opens the gate without a ring, as many times as it says, in its time', async () => {
  const w = new World({ doors: [BLIND] });
  const made = await w.intercom.createGuestCode(admin, { label: 'Такси', doors: ['Ворота'], plates: ['в 123 ос 77'], withDigits: false });
  assert.equal(made.digits, undefined);
  assert.deepEqual(made.code.plates, ['B123OC77']);
  assert.ok(made.text.includes('B123OC77') && !/\d{3} \d{3}/.test(made.text), made.text);
  await w.car({ plate: 'B123OC77' });
  assert.deepEqual(w.sent, ['open gate']);
  assert.equal(w.store.code(made.code.id)?.uses, 1);
  assert.equal(w.store.queryVisits({}).visits[0].who.name, 'Такси');
  await w.pass(5 * MINUTE);
  await w.car({ plate: 'B123OC77' });
  assert.deepEqual(w.sent, ['open gate'], 'used up');
  assert.equal(await w.intercom.panelInput('cam1', '0000'), false, 'a pass without digits is no code');
  await w.intercom.createGuestCode(admin, { label: 'Мастер', doors: ['Ворота'] });
  const listed = w.intercom.guestCodes(admin);
  assert.deepEqual(listed.map((code) => [code.label, code.withDigits]).sort(), [
    ['Мастер', true],
    ['Такси', false],
  ]);
  assert.ok(!listed.some((code) => 'hash' in code || 'salt' in code));
});

test('an instruction with a plate opens without a ring and is done; one for anyone does not', async () => {
  const w = new World({ doors: [BLIND] });
  await w.intercom.addInstruction(admin, { text: 'пускай всех', label: '*', expect: { label: '*' }, open: ['Ворота'], openOnWeak: true });
  await w.car();
  assert.deepEqual(w.sent, []);
  const { instruction } = await w.intercom.addInstruction(admin, {
    text: 'приедет сантехник, открой',
    expect: { label: 'Сантехник', plates: ['А001АА77'] },
    open: ['Ворота'],
  });
  await w.pass(2 * MINUTE);
  await w.car();
  assert.deepEqual(w.sent, ['open gate']);
  assert.ok(w.store.instruction(instruction.id)?.doneAt);
});

test('opening by a plate is off: nothing opens', async () => {
  const w = new World({ doors: [BLIND], openByPlate: undefined });
  w.store.savePerson(masha());
  await w.car();
  assert.deepEqual(w.sent, []);
});

test('whose plate moves: the word of the server about the plate goes before that about the cars together', () => {
  const cars = [{ label: 'vehicle', moving: true, zones: ['Въезд'] }];
  const plate = { type: 'license_plate', label: 'A001AA77', confidence: 0.9 };
  assert.deepEqual(carsOf({ detections: cars, attributes: [{ ...plate, moving: false, zones: [] }] }).plates, [
    { plate: 'A001AA77', score: 0.9, moving: false, zones: [] },
  ]);
  assert.equal(carsOf({ detections: cars, attributes: [plate] }).plates[0].moving, true);
  assert.equal(carsOf({ attributes: [plate], zones: ['Двор'] }).plates[0].moving, undefined);
  assert.equal(carsOf({ detections: [{ label: 'car', moving: false }] }).moving, false);
});

// ---- opening, closing, stopping ----

test('one button: no pulse to an open or opening gate, none from a rule to a gate of unknown state', async () => {
  const w = new World({ doors: [ONE_BUTTON] });
  await w.contact(false);
  assert.equal((await w.intercom.openDoorAs(admin, 'yard', 'gate')).result, 'sent');
  assert.equal(w.position(), 'opening');
  await w.contact(true);
  assert.deepEqual(await w.intercom.openDoorAs(admin, 'yard', 'gate'), { result: 'confirmed', reason: 'already' });
  await w.pass(MINUTE);
  assert.equal(w.position(), 'open');
  w.store.savePerson(masha());
  await w.car();
  assert.deepEqual(w.sent, ['open gate'], 'the pulse would have closed it on the car');
  w.facts = {};
  await w.pass(2 * MINUTE);
  await w.car();
  assert.deepEqual(w.sent, ['open gate']);
  assert.equal(w.titles().at(-1), 'Двор: не открыто — Ворота');
  assert.match(w.published.at(-1)?.body ?? '', /неизвестно, закрыты ли ворота/);
});

test('closing: a person in the picture asks once more, the gate tells when it is shut, the log says for how long', async () => {
  const w = new World({ doors: [TWO_BUTTONS] });
  await w.contact(false);
  await w.intercom.openDoorAs(admin, 'yard', 'gate');
  await w.contact(true);
  await w.pass(5 * MINUTE);
  w.seen = true;
  assert.equal((await w.intercom.closeDoorAs(admin, 'yard', 'gate')).reason, 'in_view');
  assert.deepEqual(w.sent, ['open gate']);
  assert.equal((await w.intercom.closeDoorAs(admin, 'yard', 'gate', true)).result, 'sent');
  assert.deepEqual(w.sent, ['open gate', 'close gate']);
  assert.equal(w.position(), 'closing');
  assert.equal(w.titles().at(-1), 'Двор: закрывается — Ворота');
  await w.pass(15_000);
  await w.contact(false);
  assert.equal(w.position(), 'closed');
  await w.pass(MINUTE);
  assert.ok(!w.titles().some((title) => title.includes('не закрылось')));
  const [close, open] = w.intercom.doorLog(admin, {});
  assert.deepEqual([close.action, close.who, close.result], ['close', 'Анна', 'confirmed'], 'the contact said that it shut');
  assert.equal(open.closedAt! - open.at, 5 * MINUTE + 15_000);
  assert.equal(open.door, 'Ворота');
});

test('a gate told to close that stays open is told to the household, and its entry says so', async () => {
  const w = new World({ doors: [TWO_BUTTONS] });
  await w.contact(true);
  await w.intercom.closeDoorAs(admin, 'yard', 'gate');
  await w.pass(29_000);
  assert.ok(!w.titles().some((title) => title.includes('не закрылось')));
  await w.pass(2_000);
  assert.equal(w.titles().at(-1), 'Двор: не закрылось — Ворота');
  assert.equal(w.position(), 'open');
  assert.equal(w.intercom.doorLog(admin, {})[0].result, 'failed');
});

test('closing is refused with something in the way, and for a gate that closes by itself', async () => {
  const w = new World({ doors: [TWO_BUTTONS] });
  w.facts = { contactOpen: true, obstructed: true };
  assert.equal((await w.intercom.closeDoorAs(admin, 'yard', 'gate', true)).reason, 'obstructed');
  const auto = new World({ doors: [BLIND] });
  await assert.rejects(() => auto.intercom.closeDoorAs(admin, 'yard', 'gate'), /invalid: .*closes by itself/);
  assert.deepEqual([...w.sent, ...auto.sent], []);
});

test('stop: only a gate with one button, only while it moves', async () => {
  const w = new World({ doors: [ONE_BUTTON] });
  await w.contact(false);
  assert.equal((await w.intercom.stopDoorAs(admin, 'yard', 'gate')).reason, 'already');
  await w.intercom.openDoorAs(admin, 'yard', 'gate');
  await w.contact(true);
  await w.intercom.stopDoorAs(admin, 'yard', 'gate');
  assert.equal(w.position(), 'stopped');
  assert.deepEqual(w.sent, ['open gate', 'stop gate']);
  const two = new World({ doors: [TWO_BUTTONS] });
  await assert.rejects(() => two.intercom.stopDoorAs(admin, 'yard', 'gate'), /invalid/);
});

test('rights: closing and stopping are for those who may open, the log for administrators', async () => {
  const w = new World({ doors: [TWO_BUTTONS] });
  await w.contact(true);
  await assert.rejects(() => w.intercom.closeDoorAs(guest, 'yard', 'gate'), /forbidden/);
  await assert.rejects(() => w.intercom.stopDoorAs(guest, 'yard', 'gate'), /forbidden/);
  await assert.rejects(() => w.intercom.closeDoorAs({ ...guest, cameraIds: ['other'] }, 'yard', 'gate'), /not_found/);
  assert.throws(() => w.intercom.doorLog(guest, {}), /forbidden/);
  assert.deepEqual(w.sent, []);
});

// ---- what is known of a gate ----

test('a gate with no contact: known only while its own command lasts, then not known', async () => {
  const w = new World({ doors: [BLIND] });
  assert.equal(w.position(), 'unknown');
  await w.intercom.openDoorAs(admin, 'yard', 'gate');
  assert.equal(w.position(), 'opening');
  await w.pass(21_000);
  assert.equal(w.position(), 'unknown');
});

test('opened without VION: always in the log, told when everyone is away', async () => {
  const w = new World({ doors: [ONE_BUTTON] });
  await w.contact(false);
  await w.contact(true);
  assert.deepEqual(
    w.intercom.doorLog(admin, {}).map((e) => e.by),
    ['outside'],
  );
  assert.deepEqual(w.titles(), []);
  await w.contact(false);
  w.intercom.setMode(admin, 'away');
  await w.contact(true);
  assert.deepEqual(w.titles(), ['Двор: открыто не через VION — Ворота']);
  const [second, first] = w.intercom.doorLog(admin, {});
  assert.ok(first.closedAt && !second.closedAt);
});

test("VION's own opening is not «without VION», also when the plugin has only just started", async () => {
  const w = new World({ doors: [ONE_BUTTON] });
  w.facts = { contactOpen: false };
  await w.intercom.openDoorAs(admin, 'yard', 'gate');
  w.intercom.tick();
  await w.pass(5_000);
  await w.contact(true);
  assert.deepEqual(
    w.intercom.doorLog(admin, {}).map((e) => e.by),
    ['admin'],
  );
});

test('left open: told once, and again after the next opening', async () => {
  const w = new World({ doors: [{ ...ONE_BUTTON, leftOpenMinutes: 10 }] });
  await w.contact(false);
  await w.contact(true);
  await w.pass(9 * MINUTE);
  w.intercom.tick();
  assert.deepEqual(w.titles(), []);
  await w.pass(MINUTE);
  w.intercom.tick();
  w.intercom.tick();
  assert.deepEqual(w.titles(), ['Двор: открыто уже 10 мин — Ворота']);
  await w.contact(false);
  await w.contact(true);
  await w.pass(10 * MINUTE);
  w.intercom.tick();
  assert.equal(w.titles().length, 2);
});

test("the contact of the wicket says nothing of the gate beside it; the panel's only door keeps the panel's contact", () => {
  const panel = { doors: [WICKET, BLIND], contactSensorId: 'reed' };
  assert.equal(contactOf(panel, WICKET), 'reed');
  assert.equal(contactOf(panel, BLIND), undefined);
  assert.equal(contactOf({ doors: [BLIND], contactSensorId: 'reed' }, BLIND), 'reed');
  assert.equal(contactOf(panel, ONE_BUTTON), 'reed');
});

test('a door of a panel saved before gates: opens as before, whatever is known of it', () => {
  const old: PanelDoor = { id: 'd', name: 'Дверь', via: { kind: 'lock', sensorId: 'lock1' }, relockSeconds: 5 };
  for (const position of ['closed', 'open', 'unknown'] as const) assert.deepEqual(mayGoOpen(old, position, false), { go: true });
  assert.equal(positionOf(old, {}, undefined, NOW), 'unknown');
  assert.equal(positionOf(old, { contactOpen: false }, { command: { kind: 'open', at: NOW } }, NOW), 'closed');
  assert.deepEqual(mayGoClose(ONE_BUTTON, 'opening', {}), { go: false, reason: 'moving' });
});

// ---- the hardware ----

class Sensor implements DoorSensor {
  connected = true;
  set: string[] = [];
  constructor(
    readonly id: string,
    readonly values: Record<string, unknown> = {},
  ) {}
  getValue(property: string): unknown {
    return this.values[property];
  }
  async updateValue(property: string, value: unknown): Promise<void> {
    this.values[property] = value;
    this.set.push(`${property}=${String(value)}`);
  }
}

const works = (sensors: Sensor[], confirmMs = 50) =>
  new DoorWorks({ sensor: (id) => sensors.find((s) => s.id === id), engine: () => undefined, openedAt: () => undefined, lock: () => undefined }, confirmMs);
const yard = (door: PanelDoor) => ({ id: 'yard', doors: [door] }) as Panel;

test('the relay: one pulse; a press during it is a second one, not a longer first', async () => {
  const relay = new Sensor('relay');
  const reed = new Sensor('reed', { detected: false });
  const w = works([relay, reed]);
  assert.deepEqual(await w.open(yard(ONE_BUTTON), ONE_BUTTON), { result: 'sent' });
  await w.stop(yard(ONE_BUTTON), ONE_BUTTON);
  assert.deepEqual(relay.set, ['on=true', 'on=false', 'on=true']);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.deepEqual(relay.set, ['on=true', 'on=false', 'on=true', 'on=false']);
  reed.values.detected = true;
  assert.deepEqual(await w.open(yard(ONE_BUTTON), ONE_BUTTON), { result: 'confirmed' });
});

test('a relay with no contact answers at once: nothing would confirm it in the time of waiting', async () => {
  const w = works([new Sensor('relay')], 60_000);
  const started = Date.now();
  assert.deepEqual(await w.open(yard(BLIND), BLIND), { result: 'sent' });
  assert.ok(Date.now() - started < 5_000);
});

test('a gate closes by the output for closing; a control of its own takes both commands and tells its state', async () => {
  const [relay, relay2] = [new Sensor('relay'), new Sensor('relay2')];
  await works([relay, relay2]).close(yard(TWO_BUTTONS), TWO_BUTTONS);
  assert.deepEqual([relay.set, relay2.set], [[], ['on=true']]);
  const cover = new Sensor('cover', { currentState: GarageState.Closing, obstructionDetected: true });
  const door: PanelDoor = { id: 'gate', name: 'Ворота', via: { kind: 'garage', sensorId: 'cover' }, relockSeconds: 0, kind: 'gate' };
  const w = works([cover]);
  assert.deepEqual(w.facts(yard(door), door), { position: 'closing', obstructed: true });
  assert.equal((await w.open(yard(door), door)).result, 'sent');
  await w.close(yard(door), door);
  assert.deepEqual(cover.set, [`targetState=${GarageState.Open}`, `targetState=${GarageState.Closed}`]);
  cover.connected = false;
  assert.deepEqual(w.facts(yard(door), door), {}, 'the last word of a control that is away may be old');
});

test('a lock falls back after its time; a missing sensor is said', async () => {
  const lock = new Sensor('lock1');
  const door = { ...WICKET, relockSeconds: 0.05 };
  await works([lock]).open(yard(door), door);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(lock.set, [`targetState=${LockState.Unsecured}`, `targetState=${LockState.Secured}`]);
  assert.equal((await works([]).open(yard(WICKET), WICKET)).result, 'failed');
});

// ---- what an owner sets up ----

test('a gate needs no door panel; a door does', () => {
  const gate = { name: 'Ворота', via: { kind: 'switch', sensorId: 'relay' }, kind: 'gate' };
  assert.deepEqual(checkPanel({ name: 'Двор', cameraId: 'cam1', doors: [gate] }, world).errors, undefined);
  assert.match(checkPanel({ name: 'Двор', cameraId: 'cam1', doors: [{ ...gate, kind: 'door' }] }, world).errors!.join(), /doorbellSensorIds/);
});

test('what cannot work is refused: one button without a contact or on a lock, the same output for both, a sensor of another kind', () => {
  const gate = { name: 'Ворота', via: { kind: 'switch', sensorId: 'relay' }, kind: 'gate' };
  const errors = (door: Record<string, unknown>) => (checkPanel({ name: 'Двор', cameraId: 'cam1', doors: [{ ...gate, ...door }] }, world).errors ?? []).join('; ');
  assert.match(errors({ closing: 'same' }), /contactSensorId: a gate with one button needs the contact/);
  assert.equal(errors({ closing: 'same', contactSensorId: 'reed' }), '');
  assert.match(errors({ closing: 'same', contactSensorId: 'reed', via: { kind: 'lock', sensorId: 'lock1' } }), /not a lock/);
  assert.match(errors({ closing: 'separate' }), /closeVia/);
  assert.match(errors({ closing: 'separate', closeVia: { kind: 'switch', sensorId: 'relay' } }), /the output that opens it/);
  assert.equal(errors({ closing: 'separate', closeVia: { kind: 'switch', sensorId: 'relay2' } }), '');
  assert.match(errors({ via: { kind: 'garage', sensorId: 'relay' } }), /no garage sensor/);
  assert.equal(errors({ via: { kind: 'garage', sensorId: 'cover' } }), '');
  assert.match(errors({ contactSensorId: 'relay' }), /no contact sensor/);
  assert.match(errors({ kind: 'tunnel' }), /kind: one of/);
  assert.match(errors({ travelSeconds: 900 }), /travelSeconds/);
  assert.match(errors({ leftOpenMinutes: 0 }), /leftOpenMinutes/);
});

test('a change of one thing keeps the rest of the panel: its gates, zone and notices', () => {
  const made = checkPanel(
    {
      name: 'Двор',
      cameraId: 'cam1',
      doors: [{ name: 'Ворота', via: { kind: 'switch', sensorId: 'relay' }, kind: 'gate', closing: 'same', contactSensorId: 'reed', leftOpenMinutes: 15 }],
      plateZone: 'Въезд',
      unknownCars: true,
      openByPlate: true,
    },
    world,
  ).value!;
  const next = checkPanel({ enabled: false }, world, made).value!;
  assert.deepEqual(next, { ...made, enabled: false });
  const cleared = checkPanel({ plateZone: '', unknownCars: false }, world, made).value!;
  assert.deepEqual([cleared.plateZone, cleared.unknownCars, cleared.openByPlate], [undefined, undefined, true]);
});

test('a pass: a code, a car or both; without opening by a plate the owner is warned', () => {
  const panel = { id: 'yard', enabled: true, doors: [BLIND] } as Panel;
  const check = (input: Record<string, unknown>, p = panel) => checkCodeRequest({ label: 'Такси', doors: ['Ворота'], ...input }, [p], NOW, 'Europe/Moscow', () => true);
  assert.match(check({ withDigits: false }).errors!.join(), /needs the plate/);
  assert.match(check({ plates: ['А1'] }).errors!.join(), /as it is written/);
  assert.match(check({ plates: ['А001АА77'] }).warnings!.join(), /open by a plate/);
  assert.deepEqual(check({ plates: ['А001АА77'] }, { ...panel, openByPlate: true }).warnings, []);
  assert.equal(check({}).value!.withDigits, true);
});

// ---- the assistant ----

test('the assistant closes the only gate that closes, and reads the log in words', async () => {
  const w = new World({ doors: [WICKET, TWO_BUTTONS] });
  const ctx = { userId: 'admin', role: 'admin', language: 'ru', timezone: 'Europe/Moscow', threadId: 't' } as AssistantToolContext;
  w.intercom.setMode(admin, 'home');
  await w.contact(false);
  await w.contact(true);
  const closed = await callTool(w.intercom, 'intercom_close', { panel: 'Двор' }, ctx);
  assert.deepEqual(closed.content, { door: 'Ворота', result: 'sent', reason: undefined, error: undefined });
  await w.contact(false);
  const log = (await callTool(w.intercom, 'intercom_door_log', { door: 'ворота' }, ctx)).content as Record<string, unknown>[];
  assert.deepEqual(
    log.map((e) => [e.what, e.by, e.closedAt !== undefined]),
    [
      ['close', undefined, false],
      ['open', 'without VION: a key, a remote control or from inside', true],
    ],
  );
  const status = (await callTool(w.intercom, 'intercom_status', {}, ctx)).content as { panels: { doors: { name: string; position: string }[] }[] };
  assert.equal(status.panels[0].doors[1].position, 'closed');
  assert.match((await callTool(w.intercom, 'intercom_close', { panel: 'Двор', door: 'Калитка' }, ctx)).error ?? '', /closes by itself/);
});

test('the assistant sets up a gate in names: a new one at a camera, one button only with a contact, the rest stays', async () => {
  const w = new World({ doors: [WICKET], doorbellSensorIds: ['bell'], contactSensorId: 'reed' });
  const ctx = { userId: 'admin', role: 'admin', language: 'ru', timezone: 'Europe/Moscow', threadId: 't' } as AssistantToolContext;
  const set = (input: Record<string, unknown>, who = ctx) => callTool(w.intercom, 'intercom_set_gate', input, who);
  const setup = (await callTool(w.intercom, 'intercom_setup', {}, ctx)).content as {
    devices: { name: string; is: string }[];
    panels: { doors: { contact: string }[] }[];
  };
  assert.deepEqual(
    setup.devices.map((d) => [d.name, d.is]),
    [
      ['Замок', 'lock'],
      ['Реле 1', 'relay'],
      ['Реле 2', 'relay'],
      ['Геркон', 'contact'],
      ['Ворота дома', 'gate control'],
    ],
  );
  assert.equal(setup.panels[0].doors[0].contact, 'Геркон');

  // one button without a contact could close the gate on a car: refused, nothing saved
  assert.match((await set({ panel: 'Двор', name: 'Ворота', opens: 'реле 1', closing: 'same' })).error ?? '', /one button needs the contact/);
  assert.equal(w.store.panel('yard')!.doors.length, 1);

  await set({ panel: 'двор', name: 'Ворота', opens: 'реле 1', closes: 'Реле 2', openByPlate: true });
  let panel = w.store.panel('yard')!;
  assert.deepEqual(
    panel.doors.map((d) => [d.name, d.kind, d.closing, d.contactSensorId]),
    [
      ['Калитка', 'wicket', undefined, 'reed'],
      ['Ворота', 'gate', 'separate', undefined],
    ],
    'the wicket keeps the contact that stood for the whole panel, the gate beside it does not get it',
  );
  assert.deepEqual([panel.contactSensorId, panel.openByPlate, panel.doorbellSensorIds], [undefined, true, ['bell']]);

  // only what was named changes
  const { id } = panel.doors[1];
  await set({ panel: 'yard', door: 'ворота', contact: 'Геркон', leftOpenMinutes: 15 });
  panel = w.store.panel('yard')!;
  assert.deepEqual(
    [panel.doors[1].id, panel.doors[1].closeVia, panel.doors[1].contactSensorId, panel.doors[1].leftOpenMinutes],
    [id, { kind: 'switch', sensorId: 'relay2', pulseSeconds: 3 }, 'reed', 15],
  );
  await set({ panel: 'yard', door: 'Ворота', leftOpenMinutes: 0, closing: 'auto' });
  panel = w.store.panel('yard')!;
  assert.deepEqual([panel.doors[1].leftOpenMinutes, panel.doors[1].closeVia, panel.doors[1].closing], [undefined, undefined, 'auto']);
  await set({ panel: 'yard', door: 'Ворота', remove: true });
  assert.deepEqual(
    w.store.panel('yard')!.doors.map((d) => d.name),
    ['Калитка'],
  );

  await set({ camera: 'въезд', name: 'Шлагбаум', kind: 'barrier', opens: 'Ворота дома', openByPlate: true });
  const made = w.store.panels().find((p) => p.name === 'Шлагбаум')!;
  assert.deepEqual([made.cameraId, made.doors[0].kind, made.doors[0].via, made.openByPlate], ['cam1', 'barrier', { kind: 'garage', sensorId: 'cover' }, true]);

  assert.match((await set({ panel: 'Двор', name: 'X', opens: 'Реле 9' })).error ?? '', /no "Реле 9"/);
  assert.match((await set({ panel: 'Двор' })).error ?? '', /which one to change/);
  assert.match((await set({ panel: 'Двор', door: 'Калитка', name: 'X' }, { ...ctx, role: 'user' } as AssistantToolContext)).error ?? '', /only an administrator/);
  assert.match((await callTool(w.intercom, 'intercom_setup', {}, { ...ctx, role: 'user' } as AssistantToolContext)).error ?? '', /only an administrator/);
  assert.equal(w.store.panel('yard')!.doors[0].name, 'Калитка');
});

await runTests();
