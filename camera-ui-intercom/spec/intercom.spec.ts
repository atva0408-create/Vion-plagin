// The intercom at work, on fakes of VION: a press rings, the first who answers gets the call, the agent answers when
// nobody does, the modes, opening with rights and a log, guest codes, "rang and ran", the blocked, the people who come
// in without a ring, the assistant's tools, panels and their hook, the agent tried in text, the archive's age.
// Run: npx tsx spec/intercom.spec.ts
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Hearing } from '@vionvision/speech';

import { FakeClock, flush, runTests, test } from '../../packages/vion-speech/spec/helpers.js';
import { hashSecret } from '../src/codes.js';
import { CLIP_DELAY_MS, CLIP_MARGIN_MS, Intercom, RECORDING_FILE, SOUND_FILE } from '../src/intercom.js';
import { checkProfile } from '../src/panels/profile.js';
import { placeOf } from '../src/place.js';
import { asActor } from '../src/access.js';
import { Store } from '../src/store.js';
import { callTool } from '../src/tools.js';
import { purposeOf } from '../../camera-ui-nika/src/door.js';

import type { AssistantToolContext, Notification } from '@camera.ui/sdk';
import type { VoiceActivity } from '@vionvision/speech';
import type { Actor } from '../src/access.js';
import type { ClipRequest, DoorNotice, DoorResult, IntercomHost } from '../src/intercom.js';
import type { PanelProfile } from '../src/panels/profile.js';
import type { Panel, VisitRecording } from '../src/types.js';

const NOW = Date.UTC(2026, 9, 13, 11, 5); // Tuesday 14:05 in Moscow
const admin: Actor = { userId: 'admin', role: 'admin' };
const u1: Actor = { userId: 'u1', role: 'user' };
const u2: Actor = { userId: 'u2', role: 'user' };
const GREETING = 'Здравствуйте! Разговор записывается. Чем могу помочь?';

/** Voice activity that ends an utterance at a 0 sample (other values are speech). */
class OneUtterance implements VoiceActivity {
  private current: number[] = [];
  private done: Float32Array[] = [];
  accept(samples: Float32Array): void {
    for (const sample of samples) {
      if (sample !== 0) this.current.push(sample);
      else if (this.current.length) {
        this.done.push(Float32Array.from(this.current));
        this.current = [];
      }
    }
  }
  utterance(): Float32Array | undefined {
    return this.done.shift();
  }
  speaking(): boolean {
    return this.current.length > 0;
  }
  flush(): void {
    this.current = [];
  }
}

const hookProfile = checkProfile(JSON.parse(readFileSync(new URL('../profiles/generic-hook.json', import.meta.url), 'utf8'))) as PanelProfile;

class World {
  clock = new FakeClock(NOW);
  dir = mkdtempSync(join(tmpdir(), 'intercom-'));
  store = new Store(join(this.dir, 'intercom.db'));
  published: Notification[] = [];
  opened: string[] = [];
  said: string[] = [];
  recorded: string[] = [];
  announced: string[] = [];
  /** the visits as the house (NIKA) hears of them */
  house: DoorNotice[] = [];
  openResult: DoorResult = { result: 'confirmed' };
  speakProblem: string | undefined;
  person: boolean | undefined;
  host: IntercomHost = {
    clock: this.clock,
    store: this.store,
    dataDir: this.dir,
    pluginVersion: '0.1.0',
    port: () => ({
      snapshot: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      speakProblem: () => this.speakProblem,
      sound: () => ({
        prepare: async (text) => ({
          durationMs: 500,
          play: async () => {
            this.said.push(text);
            return { status: 'spoken' };
          },
        }),
        // no microphone: the agent says its greeting and closes
        listen: async () => {
          throw new Error('no microphone');
        },
        transcribe: async () => '',
      }),
      open: async (door) => {
        this.opened.push(door.id);
        return this.openResult;
      },
      personSeen: () => this.person,
    }),
    publish: async (notification) => {
      this.published.push(notification);
    },
    nvr: async () => ({
      startRecording: async (cameraId) => {
        this.recorded.push(cameraId);
      },
      events: async () => [{ id: 'e1', triggers: ['doorbell'] }],
      favorite: async () => undefined,
    }),
    announce: async (text) => {
      this.announced.push(text);
    },
    door: (notice) => {
      this.house.push(notice);
    },
    ask: () => undefined,
    saveVoicemail: async () => undefined,
    panelsChanged: () => undefined,
    panelWorld: () => ({
      cameras: [
        { id: 'cam1', name: 'Калитка' },
        { id: 'cam2', name: 'Без динамика', speakProblem: 'no talk channel' },
      ],
      sensors: [
        { id: 'bell', type: 'doorbell', name: 'Звонок' },
        { id: 'lock1', type: 'lock', name: 'Замок' },
      ],
      profile: (id) => (id === hookProfile.id ? hookProfile : undefined),
    }),
    timeZone: () => 'Europe/Moscow',
    log: () => undefined,
    warn: () => undefined,
  };
  intercom = new Intercom(this.host);

  constructor(panel: Partial<Panel> = {}) {
    this.store.savePanel({
      id: 'gate',
      name: 'Калитка',
      cameraId: 'cam1',
      doorbellSensorIds: ['bell'],
      doors: [{ id: 'gate', name: 'Калитка', via: { kind: 'lock', sensorId: 'lock1' }, relockSeconds: 5 }],
      callUserIds: ['u1', 'u2'],
      ringMode: 'together',
      orderFirstSeconds: 15,
      openUserIds: [],
      enabled: true,
      ...panel,
    });
  }

  calls(kind = 'intercom.call'): Notification[] {
    return this.published.filter((n) => n.data?.kind === kind);
  }

  titles(): string[] {
    return this.published.map((n) => n.title);
  }

  async pass(ms: number): Promise<void> {
    await this.clock.advance(ms);
    // the files of a visit are written by the disk's threads, not by the fake clock
    await new Promise((resolve) => setTimeout(resolve, 10));
    await flush(20);
  }

  /** A face seen clearly twice: a strong identification. */
  seeFace(name: string): void {
    this.intercom.sighting('cam1', [{ name, score: 0.8 }], []);
    this.intercom.sighting('cam1', [{ name, score: 0.8 }], []);
  }

  callId(): string {
    return this.calls()[0]?.data?.callId ?? '';
  }
}

const ctx = (actor: Actor): AssistantToolContext => ({ userId: actor.userId, role: actor.role, language: 'ru', timezone: 'Europe/Moscow', threadId: 't1' });

test("a press rings the panel's users; presses during the call are counted, three in ten seconds is insistent", async () => {
  const w = new World();
  w.intercom.press('gate');
  await w.pass(100);
  const call = w.calls();
  assert.equal(call.length, 1);
  assert.equal(call[0].data?.recipients, 'u1,u2');
  assert.equal(call[0].deepLink, `/intercom/call/${call[0].data?.callId}`);
  assert.equal(call[0].tag, `intercom:${call[0].data?.callId}`);
  assert.ok(call[0].thumbnail?.length, 'the snapshot goes with the call');
  assert.deepEqual(w.recorded, ['cam1'], 'the recorder writes the panel camera');
  assert.deepEqual(w.announced, ['Звонок: Калитка'], 'the house hears the ring at home');
  w.intercom.press('gate');
  await w.pass(1_000);
  w.intercom.press('gate');
  await w.pass(100);
  assert.equal(w.calls().length, 1, 'no second call of the same panel');
  assert.ok(w.titles().includes('Калитка: настойчиво звонят'));
  assert.equal(w.store.queryVisits({}).visits.length, 1);
});

test('a local ring starts one visit and reaches the agent when the family does not answer', async () => {
  const w = new World({ doors: [], driver: { profileId: 'generic-hook', host: 'panel', username: '' } });
  w.intercom.setSettings(admin, { modes: { dnd: { agentAfterSeconds: 5, ring: 'silent', chime: false, userIds: [] } } });
  w.intercom.setMode(admin, 'dnd');
  w.intercom.toneRing('gate');
  await w.pass(100);
  const id = w.callId();
  assert.ok(id);
  assert.equal(w.calls()[0].silent, true);
  assert.equal(w.house[0].kind, 'ring');
  w.intercom.toneRing('gate');
  assert.equal(w.callId(), id);
  await w.pass(4_800);
  assert.deepEqual(w.said, []);
  await w.pass(1_000);
  assert.equal(w.said[0], GREETING);
  assert.deepEqual(w.announced, []);
  assert.equal(w.house.filter((event) => event.kind === 'answered').length, 1);
  const visits = w.store.queryVisits({}).visits;
  assert.equal(visits.length, 1);
  assert.equal(visits[0].presses, 1);
  assert.ok(!visits[0].opened);
});

test('a ringtone cannot start a call for a panel with doors, a disabled panel, or another driver', () => {
  const driver = { profileId: 'generic-hook', host: 'panel', username: '' };
  for (const panel of [{ driver }, { doors: [], driver, enabled: false }, { doors: [], driver: { ...driver, profileId: 'other' } }]) {
    const w = new World(panel);
    w.intercom.toneRing('gate');
    assert.equal(w.store.queryVisits({}).visits.length, 0);
    assert.deepEqual(w.opened, []);
  }
});

test('a real press wins over a delayed acoustic signal, even immediately after the hang-up', async () => {
  const w = new World({ doors: [], driver: { profileId: 'generic-hook', host: 'panel', username: '' } });
  w.intercom.press('gate');
  await w.pass(100);
  w.intercom.toneRing('gate');
  w.intercom.answerCall(u1, w.callId());
  w.intercom.hangUpCall(u1, w.callId());
  await w.pass(3_500);
  w.intercom.toneRing('gate');
  assert.equal(w.store.queryVisits({}).visits.length, 1);
  assert.equal(w.store.queryVisits({}).visits[0].presses, 1);
});

test('nobody answers in 25 s at home: the agent answers, the visit ends with what happened', async () => {
  const w = new World();
  w.intercom.press('gate');
  await w.pass(24_000);
  assert.deepEqual(w.said, []);
  await w.pass(2_000);
  await w.pass(1_000);
  assert.equal(w.said[0], GREETING);
  const states = w.calls('intercom.call.update').map((n) => n.data?.state);
  assert.deepEqual(states, ['agent', 'ended']);
  const visit = w.store.queryVisits({}).visits[0];
  assert.equal(visit.outcome, 'agent');
  assert.ok(visit.title, 'a title for the archive');
  assert.deepEqual(visit.nvrEventIds, ['e1'], 'the recording of the visit is linked');
  assert.equal(visit.snapshots.length, 1);
  assert.ok(existsSync(join(w.dir, 'visits', visit.id, '1.jpg')));
});

test('the first who answers gets the call, the next is told who did; the agent does not cut in', async () => {
  const w = new World();
  w.intercom.press('gate');
  await w.pass(100);
  const callId = w.callId();
  assert.deepEqual(w.intercom.answerCall({ ...u1, name: 'Маша' }, callId), { ok: true, cameraId: 'cam1' });
  assert.deepEqual(w.intercom.answerCall(u2, callId), { ok: false, taken: 'u1' });
  await w.pass(100);
  // the household is told by name, never by id
  assert.equal(w.calls('intercom.call.update').at(-1)?.title, 'Ответил(а) Маша');
  await w.pass(30_000);
  assert.deepEqual(w.said, []);
  w.intercom.hangUpCall(u1, callId);
  await w.pass(100);
  const visit = w.store.queryVisits({}).visits[0];
  assert.equal(visit.outcome, 'answered');
  assert.equal(visit.answeredBy, 'u1');
  assert.match(visit.summary ?? '', /Ответил\(а\) Маша\./);
  assert.throws(() => w.intercom.answerCall(u2, callId), /not_found/);
});

test('the agent confirms the answer to the panel before speaking and keeps the visit when the panel ends its monitor call', async () => {
  const w = new World();
  const port = w.host.port;
  const confirmation = Promise.withResolvers<void>();
  let answers = 0;
  w.host.port = (panel) => ({
    ...port(panel)!,
    answered: () => {
      answers++;
      return confirmation.promise;
    },
  });
  w.intercom.press('gate');
  await w.pass(26_000);
  assert.equal(answers, 1);
  assert.deepEqual(w.said, []);

  w.intercom.panelHungUp('gate', false);
  assert.equal(w.intercom.callState(u1, w.callId()).state, 'agent');
  confirmation.resolve();
  await w.pass(1_000);
  assert.equal(w.said[0], GREETING);
});

test('taking over from the agent shares its answer in flight and prevents its greeting', async () => {
  const w = new World();
  const port = w.host.port;
  const confirmation = Promise.withResolvers<void>();
  let answers = 0;
  let hangUps = 0;
  w.host.port = (panel) => ({
    ...port(panel)!,
    answered: () => {
      answers++;
      return confirmation.promise;
    },
    hangUp: async () => void hangUps++,
  });
  w.intercom.press('gate');
  await w.pass(26_000);
  const callId = w.callId();
  assert.deepEqual(w.intercom.takeOver(u1, callId), { ok: true, cameraId: 'cam1' });
  assert.equal(w.intercom.callState(u1, callId).state, 'answered');
  w.intercom.hangUpCall(u1, callId);
  await w.pass(100);
  assert.equal(hangUps, 0, 'hang-up waits for the pending answer');
  confirmation.resolve();
  await w.pass(100);
  assert.equal(answers, 1);
  assert.equal(hangUps, 1);
  assert.deepEqual(w.said, []);
});

test('a failed panel confirmation is recorded and the agent can still use the audio channel', async () => {
  const w = new World();
  const port = w.host.port;
  const warnings: string[] = [];
  w.host.warn = (message) => void warnings.push(message);
  w.host.port = (panel) => ({
    ...port(panel)!,
    answered: async () => {
      throw new Error('no reply to the answer');
    },
  });
  w.intercom.press('gate');
  await w.pass(26_000);
  assert.equal(w.said[0], GREETING);
  assert.ok(warnings.some((message) => message.includes('the panel did not confirm the answer')));
});

test("the panel ends its call: ringing stops as missed; a hook's end leaves a call a person answered, a SIP end does not", async () => {
  const w = new World();
  w.intercom.press('gate');
  await w.pass(100);
  w.intercom.panelHungUp('gate', false);
  await w.pass(100);
  assert.equal(w.store.queryVisits({}).visits[0].outcome, 'missed');
  w.intercom.press('gate');
  await w.pass(100);
  const callId = w.calls().at(-1)?.data?.callId ?? '';
  w.intercom.answerCall(u1, callId);
  w.intercom.panelHungUp('gate', false);
  assert.equal(w.intercom.callState(u1, callId).state, 'answered', "the panel's own call with its monitors ended, not VION's");
  w.intercom.panelHungUp('gate', true);
  await w.pass(100);
  assert.equal(w.intercom.callState(u1, callId).state, 'ended');
  assert.equal(w.store.queryVisits({}).visits[0].outcome, 'answered');
});

test('an answered call is recorded as long as it lasts, not only the first minutes', async () => {
  const w = new World();
  w.intercom.press('gate');
  await w.pass(100);
  w.intercom.answerCall(u1, w.callId());
  await w.pass(9 * 60_000);
  assert.ok(w.recorded.length >= 3, `the recorder was asked ${w.recorded.length} times in nine minutes`);
  w.intercom.hangUpCall(u1, w.callId());
  await w.pass(100);
  const asked = w.recorded.length;
  await w.pass(10 * 60_000);
  assert.equal(w.recorded.length, asked, 'not after the end');
});

test('every user declined: the agent takes the call at once', async () => {
  const w = new World();
  w.intercom.press('gate');
  await w.pass(100);
  w.intercom.declineCall(u1, w.callId());
  await w.pass(100);
  assert.deepEqual(w.said, []);
  w.intercom.declineCall(u2, w.callId());
  await w.pass(1_000);
  assert.equal(w.said[0], GREETING);
});

test('away: nobody is rung and the agent answers at once; a mode set with an end comes back to home by itself', async () => {
  const w = new World();
  assert.throws(() => w.intercom.setMode(u1, 'away'), /forbidden/);
  w.intercom.setMode(admin, 'away', NOW + 60 * 60_000);
  w.intercom.press('gate');
  await w.pass(1_000);
  assert.equal(w.calls().length, 0);
  assert.equal(w.said[0], GREETING);
  assert.deepEqual(w.announced, [], 'the house stays quiet when nobody is home');
  await w.pass(60 * 60_000);
  w.intercom.tick();
  assert.equal(w.intercom.currentMode().mode, 'home');
  assert.ok(w.titles().includes('Домофон: режим «дома» вернулся'));
  w.intercom.setSettings(admin, { modeUserIds: ['u1'] });
  assert.equal(w.intercom.setMode(u1, 'dnd').mode, 'dnd');
});

// VION limits a user to some cameras (cameraAccess) and to talk or not: the server shut such a user out of the whole
// intercom, their own cameras' panels too (2026-10-19). Now the actor brings its cameras and its right to talk: the
// panels, calls, doors and visits of other cameras are none of theirs, a call is answered and spoken to with the
// right to talk only, and every notice of a panel carries its camera for the server to tell only those who see it.
test('a user limited to some cameras: the panels, calls, doors and visits of their cameras only; talking needs the right', async () => {
  const w = new World();
  w.store.savePanel({ ...w.store.panel('gate')!, id: 'back', name: 'Задняя', cameraId: 'cam2', doors: [{ id: 'back', name: 'Задняя', via: { kind: 'lock', sensorId: 'lock1' }, relockSeconds: 5 }], doorbellSensorIds: [] });
  for (const id of ['gate', 'back']) w.store.savePanel({ ...w.store.panel(id)!, openUserIds: ['nanny'] });
  const nanny = asActor({ userId: 'nanny', role: 'user', cameraIds: ['cam1'] });
  const quiet = asActor({ userId: 'nanny', role: 'user', cameraIds: ['cam1'], talk: false });
  assert.deepEqual(nanny.cameraIds, ['cam1']);
  assert.equal(asActor({ userId: 'a', role: 'admin', cameraIds: [] }).cameraIds, undefined, 'an admin is never limited');

  w.intercom.press('gate');
  w.intercom.press('back');
  await w.pass(100);
  const calls = w.calls();
  const gateCall = calls.find((n) => n.data?.panelId === 'gate')!.data!.callId;
  const backCall = calls.find((n) => n.data?.panelId === 'back')!.data!.callId;
  // every notice of a panel names its camera
  assert.ok(w.published.filter((n) => n.data?.panelId).every((n) => n.data?.cameraId === (n.data?.panelId === 'back' ? 'cam2' : 'cam1')), JSON.stringify(w.published.map((n) => n.data)));

  const state = w.intercom.intercomState(nanny) as { panels: { id: string }[]; calls: { panelId: string }[] };
  assert.deepEqual(state.panels.map((p) => p.id), ['gate']);
  assert.deepEqual(state.calls.map((c) => c.panelId), ['gate']);
  assert.throws(() => w.intercom.answerCall(nanny, backCall), /not_found/, "another camera's call is no call of theirs");
  assert.throws(() => w.intercom.callState(nanny, backCall), /not_found/);
  await assert.rejects(w.intercom.openDoorAs(nanny, 'back', 'back'), /not_found/);
  assert.throws(() => w.intercom.answerCall(quiet, gateCall), /forbidden/, 'answering is talking');
  await assert.rejects(w.intercom.sayInCall(quiet, gateCall, 'Оставьте у двери'), /forbidden/);
  assert.deepEqual(w.intercom.answerCall(nanny, gateCall), { ok: true, cameraId: 'cam1' });
  assert.equal((await w.intercom.openDoorAs(nanny, 'gate', 'gate')).result, 'confirmed');
  w.intercom.hangUpCall(nanny, gateCall);
  w.intercom.hangUpCall(admin, backCall);
  await w.pass(100);

  const visits = w.intercom.visits(nanny, {});
  assert.deepEqual(visits.visits.map((v) => v.panelId), ['gate']);
  assert.deepEqual(w.intercom.visits(nanny, { panelIds: ['back'] }).visits, [], 'asked for another camera: nothing, not everything');
  assert.equal(w.intercom.visits(admin, {}).visits.length, 2);
  const backVisit = w.intercom.visits(admin, { panelIds: ['back'] }).visits[0]!;
  assert.throws(() => w.intercom.visit(nanny, backVisit.id), /not_found/);
  assert.throws(() => w.intercom.markVisitSeen(nanny, backVisit.id), /not_found/);
  await assert.rejects(w.intercom.visitFile(nanny, backVisit.id, '1.jpg'), /not_found/);
  assert.equal(w.intercom.visit(nanny, visits.visits[0]!.id).panelId, 'gate');
  // the answer, the opening and the end were told with the camera too (a limited user's call card is ended by them)
  const told = w.published.filter((n) => n.data?.panelId);
  assert.ok(told.some((n) => n.data?.kind === 'intercom.call.update'), 'the updates of the calls were told');
  for (const n of told) assert.equal(n.data?.cameraId, n.data?.panelId === 'back' ? 'cam2' : 'cam1', `${n.title}: ${JSON.stringify(n.data)}`);
});

test('opening: a user needs the right of the panel; the opening is logged and told; an unconfirmed command says so', async () => {
  const w = new World();
  await assert.rejects(w.intercom.openDoorAs(u1, 'gate', 'gate'), /forbidden/);
  assert.deepEqual(await w.intercom.openDoorAs(admin, 'gate', 'Калитка'), { result: 'confirmed' });
  assert.deepEqual(w.opened, ['gate']);
  const log = w.store.doorLog();
  assert.equal(log.length, 1);
  assert.equal(log[0].by, 'admin');
  assert.equal(w.published.at(-1)?.title, 'Калитка: открыто — Калитка');
  w.store.savePanel({ ...w.store.panel('gate')!, openUserIds: ['u1'] });
  w.openResult = { result: 'sent' };
  assert.equal((await w.intercom.openDoorAs(u1, 'gate', 'gate')).result, 'sent');
  assert.match(w.published.at(-1)?.body ?? '', /команда отправлена, подтверждения нет/);
  assert.match(w.published.at(-1)?.body ?? '', /открыл\(а\) пользователь/, 'a user whose name is not known is not named by id');
  await w.intercom.openDoorAs({ ...u1, name: 'Маша' }, 'gate', 'gate');
  assert.match(w.published.at(-1)?.body ?? '', /открыл\(а\) Маша/);
});

test('a guest code: opening wants it, it is given once, typed at the panel it opens once; guessing closes the panel', async () => {
  const w = new World();
  await assert.rejects(
    () => w.intercom.addInstruction(admin, { text: 'сантехник, открой', expect: { label: 'сантехник' }, open: ['Калитка'] }),
    /face, a plate or a guest code/,
  );
  const made = await w.intercom.addInstruction(admin, { text: 'сантехник, открой', expect: { label: 'сантехник' }, open: ['Калитка'], guestCode: true });
  assert.ok(made.code && /^\d{6}$/.test(made.code.digits));
  assert.ok(made.code.text.includes(`${made.code.digits.slice(0, 3)} ${made.code.digits.slice(3)}`));
  const stored = JSON.stringify(w.store.codes());
  assert.ok(!stored.includes(made.code.digits), 'only the hash is kept');
  assert.equal(await w.intercom.panelInput('cam1', made.code.digits), true);
  assert.deepEqual(w.opened, ['gate']);
  assert.equal(w.store.codes()[0].uses, 1);
  await w.pass(100);
  // a guest with a code needs nobody: no ring, no call in the state, a visit of its own in the archive
  assert.equal(w.calls().length, 0, 'a code typed with no call rings nobody');
  const entry = w.store.queryVisits({}).visits[0];
  assert.deepEqual([entry.trigger, entry.outcome, entry.title], ['code', 'opened', 'Вход по коду: сантехник']);
  // nothing was said at the door: no file of it is made, and the house neither hears of it nor reads it
  await w.pass(CLIP_DELAY_MS + 1_000);
  assert.equal(entry.recording, undefined);
  assert.deepEqual(w.intercom.houseVisits({}), [], 'no visit for the house');
  assert.throws(() => w.intercom.houseVisit(entry.id), /not_found/);
  assert.equal(await w.intercom.panelInput('cam1', made.code.digits), false, 'used up');
  const wrong = made.code.digits === '000000' ? '111111' : '000000';
  assert.equal(await w.intercom.panelInput('cam1', wrong), false);
  assert.equal(await w.intercom.panelInput('cam1', wrong), false, 'the third try of the visit');
  assert.equal((w.intercom.intercomState(admin).calls as unknown[]).length, 0, 'the quiet visit is no call');
  await w.pass(61_000);
  assert.equal(w.store.queryVisits({}).visits[0].title, 'Неверный код на клавиатуре');
  // the visitor rings after a wrong code: the ring is a call
  await w.intercom.panelInput('cam1', wrong);
  w.intercom.press('gate');
  await w.pass(100);
  assert.equal(w.calls().length, 1);
  w.intercom.hangUpCall(admin, w.calls().at(-1)?.data?.callId ?? '');
  await w.pass(100);
  assert.equal(await w.intercom.panelInput('cam1', wrong), false);
  assert.equal(await w.intercom.panelInput('cam1', wrong), false);
  assert.ok(w.titles().includes('Калитка: подбирали код'), 'five wrong codes on the panel within ten minutes');
  // the visit tells the codes in the household's language
  const details = w.store
    .queryVisits({})
    .visits.flatMap((v) => v.actions)
    .filter((a) => a.kind === 'code')
    .map((a) => a.detail);
  assert.ok(details.some((d) => d?.startsWith('код гостя «')));
  assert.ok(details.includes('неверный код'));
});

test('"rang and ran" three times: the panel stops calling for ten minutes, with one notice', async () => {
  const w = new World();
  w.person = false;
  for (let i = 0; i < 3; i++) {
    w.intercom.press('gate');
    await w.pass(26_000);
    await w.pass(1_000);
  }
  assert.deepEqual(w.said, [], 'the agent does not talk to an empty street');
  assert.equal(w.store.queryVisits({ outcomes: ['nobody'] }).visits.length, 3);
  assert.equal(w.titles().filter((t) => t === 'Калитка: звонят и убегают').length, 1);
  const rang = w.calls().length;
  w.intercom.press('gate');
  await w.pass(1_000);
  assert.equal(w.calls().length, rang, 'silenced');
});

test('a face VION knows by name, nobody in the directory: the owners are told who rings, the panel never says it', async () => {
  const w = new World();
  w.seeFace('полудурок');
  w.intercom.press('gate');
  await w.pass(1_000);
  const call = w.calls()[0];
  assert.equal(call?.body, 'полудурок', 'the push names who rings');
  await w.pass(30_000);
  assert.ok(w.said.length > 0, 'the agent spoke');
  assert.ok(!w.said.some((text) => text.includes('полудурок')), `said at the panel: ${JSON.stringify(w.said)}`);
  // the archive names who came too: a visit of 2026-12-01 read «Незнакомый посетитель» while VION knew the face
  const visit = w.store.queryVisits({}).visits[0];
  assert.equal(visit?.who.name, 'полудурок', 'the visit in the archive names who came');
  assert.equal(visit?.who.personId, undefined, 'no person of the directory is made up for it');
});

test('the house hears of a visit (NIKA shows it on a TV): the ring with its snapshot and who, who answered, how it ended', async () => {
  const kinds = (w: World) => w.house.map((n) => [n.kind, n.by ?? n.outcome ?? ''].join(':'));
  // a person answers
  const w = new World();
  w.intercom.press('gate');
  await w.pass(100);
  const ring = w.house[0];
  assert.equal(ring?.kind, 'ring');
  assert.deepEqual([...(ring.snapshot ?? [])], [0xff, 0xd8, 0xff, 0xd9], 'the snapshot of the ring');
  assert.deepEqual([ring.panel.id, ring.panel.cameraId, ring.mode, ring.rung, ring.who], ['gate', 'cam1', 'home', true, undefined]);
  assert.ok(ring.at >= NOW && ring.at <= NOW + 100, 'when it rang');
  const visitId = w.store.queryVisits({}).visits[0].id;
  w.intercom.answerCall(u1, w.callId());
  await w.pass(100);
  w.intercom.hangUpCall(u1, w.callId());
  await w.pass(100);
  assert.deepEqual(kinds(w), ['ring:', 'answered:owner', 'ended:answered', 'summary:answered']);
  assert.ok(w.house.every((n) => n.visitId === visitId), 'all of one visit');
  // what the visit came to, for «who came?»: the owners' title and summary, and that the visitor said nothing
  const told = w.house.at(-1)!;
  const visit = w.store.queryVisits({}).visits[0];
  assert.ok(told.summary, 'a summary');
  assert.deepEqual([told.title, told.summary, told.spoke], [visit.title, visit.summary, false]);

  // nobody answers: the agent does (the world's agent has no microphone: it greets and ends the call)
  const a = new World();
  a.intercom.press('gate');
  await a.pass(27_000);
  assert.deepEqual(kinds(a), ['ring:', 'answered:agent', 'ended:agent', 'summary:agent']);

  // a face VION knows: the house is told who came; away: nobody is rung
  const f = new World();
  f.seeFace('Виолетта');
  f.intercom.setMode(admin, 'away');
  f.intercom.press('gate');
  await f.pass(1_000);
  assert.deepEqual([f.house[0]?.who, f.house[0]?.mode, f.house[0]?.rung], [['Виолетта'], 'away', false]);

  // the door opened during the ring: the visit ended as opened, though nobody answered the call
  const o = new World();
  o.intercom.press('gate');
  await o.pass(100);
  await o.intercom.openDoorAs(admin, 'gate', 'gate');
  o.intercom.hangUpCall(admin, o.callId());
  await o.pass(100);
  assert.equal(o.house.at(-1)?.outcome, 'opened');

  // the panel ends the call before its snapshot came: no ring went, so no end goes either
  const q = new World();
  q.intercom.press('gate');
  q.intercom.panelHungUp('gate', false);
  await q.pass(1_000);
  assert.equal(q.store.queryVisits({}).visits.length, 1);
  assert.deepEqual(q.house, []);
});

test("a visitor the household knows by face: no request to the model carries the name, the owners' title does", async () => {
  const w = new World();
  const asked: string[] = [];
  const cameras = new Set<string>();
  w.host.ask = (cameraId) => async (request) => {
    cameras.add(cameraId);
    asked.push(JSON.stringify(request));
    return { ok: false, reason: 'error', message: 'the test model answers nothing' };
  };
  // the visitor says one phrase to the agent after its greeting: an utterance of the world's hearing, read as text
  let hearing: Hearing | undefined;
  const port = w.host.port.bind(w.host);
  w.host.port = (panel) => {
    const real = port(panel)!;
    return {
      ...real,
      sound: () => ({
        ...real.sound(),
        listen: async () => {
          hearing = new Hearing(new OneUtterance(), w.clock);
          return { hearing, ended: new Promise<undefined>(() => undefined), stop: () => undefined };
        },
        transcribe: async () => 'Это я, откройте',
      }),
    };
  };
  w.seeFace('Виолетта');
  w.intercom.press('gate');
  await w.pass(26_000);
  await w.pass(3_000);
  assert.ok(hearing, 'the agent listens');
  hearing.feed(Float32Array.of(0.5, 0.5, 0));
  await w.pass(5_000);
  // the agent may have ended the call itself (the model answered nothing, its templates did)
  if ((w.intercom.intercomState(admin).calls as unknown[]).length) w.intercom.hangUpCall(admin, w.callId());
  await w.pass(1_000);
  const visit = w.store.queryVisits({}).visits[0];
  assert.ok(visit.transcript.some((line) => line.from === 'visitor'), `the visitor was heard: ${JSON.stringify(visit.transcript)}`);
  assert.ok(asked.some((request) => request.includes('You write for the owners')), 'the summary was asked of the model');
  assert.deepEqual([...cameras], ['cam1'], 'the model is asked about the camera of the panel');
  assert.deepEqual(
    asked.filter((request) => request.includes('Виолетта')),
    [],
  );
  assert.match(visit.title ?? '', /^Виолетта/, 'the owners read who came');
  const told = w.house.find((notice) => notice.kind === 'summary');
  assert.deepEqual([told?.who, told?.spoke, told?.title], [['Виолетта'], true, visit.title], 'the house hears who came and that they spoke');
});

test("the owner's words retold for the visitor: the model is asked as for the owner's words, the voice says them as the owner's", async () => {
  const w = new World();
  const asked: string[] = [];
  w.host.ask = () => async (request) => {
    asked.push(request.system ?? '');
    return { ok: true, text: '', json: { say: 'Оставьте, пожалуйста, посылку у двери квартиры.' }, usage: { promptTokens: 0, completionTokens: 0 } };
  };
  const prepared: [string, string | undefined][] = [];
  const port = w.host.port.bind(w.host);
  w.host.port = (panel) => {
    const real = port(panel)!;
    return {
      ...real,
      sound: () => ({
        ...real.sound(),
        prepare: async (text, purpose) => ((prepared.push([text, purpose]), { durationMs: 500, play: async () => ({ status: 'spoken' }) })),
        // a microphone that hears nothing: the agent stays in the call for the owner's words
        listen: async () => ({ hearing: new Hearing(new OneUtterance(), w.clock), ended: new Promise<undefined>(() => undefined), stop: () => undefined }),
      }),
    };
  };
  w.intercom.press('gate');
  await w.pass(100);
  await w.intercom.sayInCall(admin, w.callId(), 'пусть оставит у двери квартиры', false);
  await w.pass(3_000);
  const retell = asked.find((system) => system.startsWith('Retell'));
  assert.ok(retell, `the retelling was asked: ${JSON.stringify(asked)}`);
  assert.equal(purposeOf({ system: [retell] }), 'owner');
  assert.deepEqual(
    prepared.find(([text]) => text.startsWith('Оставьте, пожалуйста')),
    ['Оставьте, пожалуйста, посылку у двери квартиры.', 'owner'],
  );
  assert.ok(prepared.filter(([, purpose]) => purpose === 'door').length > 0, "the agent's greeting is the door's");
  w.intercom.hangUpCall(admin, w.callId());
  await w.pass(1_000);
});

test('a code typed with no call is no visit for the house', async () => {
  const w = new World();
  const made = await w.intercom.addInstruction(admin, { text: 'сантехник, открой', expect: { label: 'сантехник' }, open: ['Калитка'], guestCode: true });
  assert.equal(await w.intercom.panelInput('cam1', made.code!.digits), true);
  await w.pass(61_000);
  assert.equal(w.store.queryVisits({}).visits.length, 1);
  assert.deepEqual(w.house, []);
});

test('a blocked person known by face: no ring, a short answer, the owners are told', async () => {
  const w = new World();
  w.intercom.setPerson(admin, { name: 'Вася', role: 'blocked', faceNames: ['vasya'], blockedSeverity: 'critical' });
  w.seeFace('vasya');
  w.intercom.press('gate');
  await w.pass(1_000);
  assert.equal(w.calls().length, 0);
  assert.equal(w.said[0], 'Хозяева не могут подойти.');
  const notice = w.published.find((n) => n.title === 'Калитка: Вася');
  assert.equal(notice?.severity, 'critical');
});

test('a person who comes in without a ring: known by face, with access now, the door opens and nobody is called', async () => {
  const w = new World();
  const { person, warnings } = w.intercom.setPerson(admin, {
    name: 'Маша',
    role: 'family',
    faceNames: ['masha'],
    access: [{ doors: ['Калитка'] }],
    openWithoutRing: true,
  });
  assert.deepEqual(warnings, []);
  assert.equal(person.access[0].doors[0], 'gate');
  w.seeFace('masha');
  w.intercom.press('gate');
  await w.pass(1_000);
  assert.deepEqual(w.opened, ['gate']);
  // the door opens without her name said through the panel: the household's word for her is theirs
  assert.deepEqual(w.said, ['Открываю.']);
  assert.equal(w.calls().length, 0);
  assert.equal(w.store.doorLog()[0].by, `rule:${person.id}`);
  assert.equal(w.store.queryVisits({}).visits[0].outcome, 'opened');
});

test("the assistant's tools: an instruction in words, the archive with links to visits, errors the model can repair", async () => {
  const w = new World();
  const added = await callTool(
    w.intercom,
    'intercom_add_instruction',
    { text: 'приедет курьер Озона, пусть оставит у калитки', label: 'курьер Озона', companies: ['Озон'], say: 'Оставьте, пожалуйста, у калитки.' },
    ctx(u1),
  );
  const created = (added.content as { created: { expect: string; recognizedBy: string } }).created;
  assert.equal(created.expect, 'курьер Озона');
  assert.equal(created.recognizedBy, 'what the visitor says');
  assert.equal(w.store.instructions()[0].threadId, 't1', 'the result goes back to the thread');
  w.intercom.press('gate');
  await w.pass(100);
  w.intercom.hangUpCall(u1, w.callId());
  await w.pass(100);
  const visits = await callTool(w.intercom, 'intercom_visits', {}, ctx(u1));
  assert.equal((visits.content as { visits: unknown[] }).visits.length, 1);
  assert.equal((visits.references?.[0] as unknown as { kind: string }).kind, 'intercom-visit');
  const open = await callTool(w.intercom, 'intercom_open', { panel: 'Калитка' }, ctx(u1));
  assert.match(open.error ?? '', /forbidden/);
  assert.match((await callTool(w.intercom, 'intercom_set_mode', { mode: 'party' }, ctx(admin))).error ?? '', /mode: one of/);
  const listed = await callTool(w.intercom, 'intercom_instructions', {}, ctx(u2));
  assert.deepEqual(listed.content, [], "another user's instructions are not listed");
});

test('panels: checked on save; a camera that cannot speak is a warning; a hook model gives its address once, the password stays apart', async () => {
  const w = new World();
  const draft = { name: 'Ворота', cameraId: 'cam2', driver: { profileId: hookProfile.id, host: '10.0.0.5', username: 'admin', password: 'secret-1' } };
  assert.throws(() => w.intercom.savePanel(u1, draft), /forbidden/);
  assert.throws(() => w.intercom.savePanel(admin, { ...draft, cameraId: 'nope' }), /cameraId/);
  const saved = w.intercom.savePanel(admin, draft);
  assert.ok(saved.warnings.some((warning) => warning.includes('no talk channel')));
  const token = saved.hookPath?.split('/').at(-1) ?? '';
  assert.match(saved.hookPath ?? '', new RegExp(`^/api/intercom/hook/${saved.panel.id}/[a-f0-9]{32}$`));
  assert.equal(await w.intercom.hookTokenMatches(saved.panel, token), true);
  assert.equal(await w.intercom.hookTokenMatches(saved.panel, 'f'.repeat(32)), false);
  assert.match(w.store.panel(saved.panel.id)?.driver?.hookTokenHash ?? '', /^sha256:[a-f0-9]{64}$/, 'a fast hash: the address is open to anyone');
  // a token hashed by scrypt before: still taken, and kept as the fast hash from then on
  const legacy = { ...saved.panel, driver: { ...saved.panel.driver!, hookTokenHash: hashSecret(token, saved.panel.id).hash } };
  w.store.savePanel(legacy);
  assert.equal(await w.intercom.hookTokenMatches(legacy, 'f'.repeat(32)), false);
  assert.equal(await w.intercom.hookTokenMatches(legacy, token), true);
  assert.match(w.store.panel(saved.panel.id)?.driver?.hookTokenHash ?? '', /^sha256:/);
  assert.ok(!JSON.stringify(w.store.panels()).includes('secret-1'), 'the password is not in the panel');
  assert.equal(w.intercom.panelPassword(saved.panel.id), 'secret-1');
  assert.equal(w.intercom.savePanel(admin, { id: saved.panel.id, name: 'Ворота у дороги' }).hookPath, undefined, 'the address is given once');
});

test('the agent tried in text: it answers and tells what it would do, and does nothing', async () => {
  const w = new World();
  await w.intercom.addInstruction(admin, { text: 'курьер Озона', expect: { label: 'курьер Озона', companies: ['Озон'] }, say: 'Оставьте у калитки.' });
  const first = await w.intercom.simulate(admin, 's1', '');
  assert.equal(first.say, GREETING);
  const reply = await w.intercom.simulate(admin, 's1', 'Здравствуйте, я из Озона');
  assert.equal(reply.say, 'Хозяева просили передать: Оставьте у калитки.');
  assert.equal((reply.matched as { label: string }).label, 'курьер Озона');
  assert.deepEqual(w.published, []);
  assert.deepEqual(w.store.doorLog(), []);
  assert.equal(w.store.instructions()[0].doneAt, undefined, 'a test does not use the instruction up');
  await assert.rejects(w.intercom.simulate(u1, 's2', ''), /forbidden/);
});

test('settings are checked; old visits go with their files', async () => {
  const w = new World();
  assert.throws(() => w.intercom.setSettings(u1, { retentionDays: 1 }), /forbidden/);
  assert.throws(() => w.intercom.setSettings(admin, { agent: { speed: 5 } }), /agent.speed/);
  w.intercom.setSettings(admin, { retentionDays: 1 });
  w.intercom.press('gate');
  await w.pass(100);
  w.intercom.hangUpCall(u1, w.callId());
  await w.pass(100);
  const visit = w.store.queryVisits({}).visits[0];
  assert.ok(existsSync(join(w.dir, 'visits', visit.id)));
  await w.pass(2 * 24 * 60 * 60_000);
  w.intercom.tick();
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(w.store.queryVisits({}).visits.length, 0);
  assert.ok(!existsSync(join(w.dir, 'visits', visit.id)));
});

test('where a panel stands, from the floor plan: the rooms on both sides of its passage and the notes', () => {
  const panel = new World().store.panel('gate')!;
  const plan = {
    rooms: {
      rooms: [
        { id: 'street', name: 'Улица', outdoor: true },
        { id: 'yard', name: 'Двор' },
      ],
    },
    plan: {
      connections: [{ id: 'c1', fromRoomId: 'street', toRoomId: 'yard', note: 'почтовый ящик слева' }],
      sensors: [{ sensorId: 'bell', roomId: 'street', connectionId: 'c1', note: '' }],
    },
  };
  assert.equal(placeOf(panel, plan), 'between "Улица" (outdoors) and "Двор"; почтовый ящик слева');
  assert.equal(placeOf(panel, { ...plan, plan: { ...plan.plan, sensors: [] } }), undefined, 'not on the plan');
  assert.equal(placeOf(panel, undefined), undefined);
});

test('a visit is kept as one file: the sound heard at the panel laid into its video; the house hears «recorded» last, every time', async () => {
  // a world whose panel gives sound and whose recorder cuts a clip
  const made: ClipRequest[] = [];
  const soundStarts: number[] = [];
  const kept = (w: World, clip: (request: ClipRequest) => Promise<Omit<VisitRecording, 'file'>>, sound = true) => {
    w.host.recordSound = async (_panel, file) => {
      if (!sound) return undefined;
      writeFileSync(file, 'aac');
      const startedAt = w.clock.now();
      soundStarts.push(startedAt);
      return { startedAt, stop: async () => ({ bytes: 3 }) };
    };
    w.host.makeClip = async (request) => {
      made.push(request);
      return clip(request);
    };
  };
  const visitOf = (w: World) => w.store.queryVisits({}).visits[0];
  const dirOf = (w: World) => join(w.dir, 'visits', visitOf(w).id);

  const w = new World();
  kept(w, async (request) => {
    writeFileSync(request.out, 'mp4');
    return { video: true, audio: true, seconds: 12, bytes: 3 };
  });
  w.intercom.press('gate');
  await w.pass(100);
  const rangAt = visitOf(w).startedAt;
  w.intercom.answerCall(u1, w.callId());
  await w.pass(2_000);
  w.intercom.hangUpCall(u1, w.callId());
  await w.pass(100);
  assert.ok(existsSync(join(dirOf(w), SOUND_FILE)), 'the sound was written from the ring on');
  // the recorder closes its segment first: no file and no word of it before that
  await w.pass(CLIP_DELAY_MS - 1_000);
  assert.equal(made.length, 0, 'not made before the recorder closed its segment');
  assert.ok(!w.house.some((n) => n.kind === 'recorded'));
  await w.pass(2_000);
  assert.equal(made.length, 1);
  const visit = visitOf(w);
  assert.deepEqual([made[0].cameraId, made[0].fromMs, made[0].toMs], ['cam1', rangAt - CLIP_MARGIN_MS, visit.endedAt! + CLIP_MARGIN_MS], 'the visit with its margins');
  assert.deepEqual([made[0].sound?.file, made[0].sound?.startedAt], [join(dirOf(w), SOUND_FILE), soundStarts[0]], 'the sound and when it began');
  assert.ok(soundStarts[0] >= rangAt && soundStarts[0] < rangAt + 1_000, 'written from the ring on');
  assert.equal(made[0].out, join(dirOf(w), RECORDING_FILE));
  assert.deepEqual(visit.recording, { file: RECORDING_FILE, video: true, audio: true, seconds: 12, bytes: 3 }, 'kept with the visit');
  assert.ok(!existsSync(join(dirOf(w), SOUND_FILE)), 'the sound is inside the file now: not kept twice');
  const told = w.house.at(-1)!;
  assert.equal(told.kind, 'recorded', 'the last word of a visit');
  assert.deepEqual(told.recording, { video: true, audio: true, seconds: 12, bytes: 3 }, 'what the file holds, without the file');

  // the recorder gave no clip: the sound alone is the file, and the house hears why there is no video
  const s = new World();
  kept(s, async (request) => {
    writeFileSync(request.out, 'm4a');
    return { video: false, audio: true, seconds: 4, bytes: 3, error: 'no video: no recordings in the selected range' };
  });
  s.intercom.press('gate');
  await s.pass(100);
  s.intercom.hangUpCall(admin, s.callId());
  await s.pass(CLIP_DELAY_MS + 1_000);
  assert.deepEqual(s.house.at(-1)?.recording, { video: false, audio: true, seconds: 4, bytes: 3, error: 'no video: no recordings in the selected range' });
  assert.equal(visitOf(s).recording?.file, RECORDING_FILE);

  // a panel without sound: the video alone, and why there is no sound
  const n = new World();
  kept(n, async (request) => {
    writeFileSync(request.out, 'mp4');
    return { video: true, audio: false, seconds: 3, bytes: 3 };
  }, false);
  n.intercom.press('gate');
  await n.pass(100);
  n.intercom.hangUpCall(admin, n.callId());
  await n.pass(CLIP_DELAY_MS + 1_000);
  assert.equal(made.at(-1)?.sound, undefined, 'no sound to lay in');
  assert.deepEqual(n.house.at(-1)?.recording, { video: true, audio: false, seconds: 3, bytes: 3, error: 'the panel gave no sound' });

  // the clip failed altogether: the house still hears it, the visit keeps the reason, the sound stays for later
  const f = new World();
  kept(f, async () => {
    throw new Error('the disk is full');
  });
  f.intercom.press('gate');
  await f.pass(100);
  f.intercom.hangUpCall(admin, f.callId());
  await f.pass(CLIP_DELAY_MS + 1_000);
  assert.deepEqual(f.house.at(-1)?.recording, { video: false, audio: false, error: 'the disk is full' });
  assert.deepEqual(visitOf(f).recording, { video: false, audio: false, error: 'the disk is full' });
  assert.ok(existsSync(join(dirOf(f), SOUND_FILE)), 'the sound is not thrown away with a file that was not made');

  // a server that cannot make it (an older VION): «recorded» with the reason all the same
  const o = new World();
  o.intercom.press('gate');
  await o.pass(100);
  o.intercom.hangUpCall(admin, o.callId());
  await o.pass(CLIP_DELAY_MS + 1_000);
  assert.deepEqual(o.house.at(-1)?.recording, { video: false, audio: false, error: 'this server cannot make the file of a visit' });

  // the visit deleted meanwhile: nothing is made for it, and the house is not left waiting
  const d = new World();
  const before = made.length;
  kept(d, async (request) => {
    writeFileSync(request.out, 'mp4');
    return { video: true, audio: true, seconds: 1, bytes: 3 };
  });
  d.intercom.press('gate');
  await d.pass(100);
  d.intercom.hangUpCall(admin, d.callId());
  await d.pass(100);
  await d.intercom.deleteVisit(admin, visitOf(d).id);
  await d.pass(CLIP_DELAY_MS + 1_000);
  assert.equal(made.length, before, 'nothing made for a deleted visit');
  assert.deepEqual(d.house.at(-1)?.recording, { video: false, audio: false, error: 'the visit was deleted' });
});

test('the house reads the visits it heard of, one with what was said at the door, and where its file is', async () => {
  const w = new World();
  w.host.makeClip = async (request) => {
    writeFileSync(request.out, 'mp4');
    return { video: true, audio: true, seconds: 5, bytes: 3 };
  };
  // nobody answers: the agent greets (the world's agent has no microphone: it greets and ends the call)
  w.intercom.press('gate');
  await w.pass(27_000);
  const id = w.store.queryVisits({}).visits[0].id;

  // the file is not made yet: the house sees null and is told so when it asks for it
  const before = w.intercom.houseVisits({});
  assert.equal(before.length, 1);
  assert.deepEqual([before[0].visit, before[0].panel, before[0].recording, before[0].outcome], [id, { id: 'gate', name: 'Калитка' }, null, 'agent']);
  assert.equal(before[0].at, new Date(w.store.visit(id)!.startedAt).toISOString());
  const stored = w.store.visit(id)!;
  assert.deepEqual([before[0].title, before[0].summary], [stored.title || undefined, stored.summary || undefined], 'what the visit came to, as the archive has it');
  assert.ok(before[0].title, 'a title');
  assert.equal(before[0].transcript, undefined, 'the list carries no conversation');
  assert.throws(() => w.intercom.houseRecording(id), /^Error: unavailable: the file of the visit is still being made$/);

  await w.pass(CLIP_DELAY_MS + 1_000);
  assert.deepEqual(w.intercom.houseVisits({})[0].recording, { video: true, audio: true, seconds: 5, bytes: 3 }, 'without the file name');
  const one = w.intercom.houseVisit(id);
  assert.ok(
    one.transcript?.some((line) => line.who === 'agent' && line.text === GREETING),
    `what the agent said (${JSON.stringify(one.transcript)})`,
  );
  assert.ok(one.transcript?.every((line) => !Number.isNaN(Date.parse(line.at))), 'each line with its time');
  assert.deepEqual(w.intercom.houseRecording(id), { path: join(w.dir, 'visits', id, RECORDING_FILE), seconds: 5 });
  // the visit's page plays it too
  assert.equal((await w.intercom.visitFile(admin, id, RECORDING_FILE)).mimeType, 'video/mp4');

  // the time asked: none after it, the one within it
  assert.deepEqual(w.intercom.houseVisits({ since: w.clock.now() + 60_000 }), []);
  assert.equal(w.intercom.houseVisits({ since: w.clock.now() - 10 * 60_000, until: w.clock.now() }).length, 1);
  assert.throws(() => w.intercom.houseVisit('no-such-visit'), /not_found/);

  // a visit whose file could not be made: the reason, not an address
  const f = new World();
  f.host.makeClip = async () => ({ video: false, audio: false, error: 'no video: the recorder is off' });
  f.intercom.press('gate');
  await f.pass(100);
  f.intercom.hangUpCall(admin, f.callId());
  await f.pass(CLIP_DELAY_MS + 1_000);
  const failed = f.store.queryVisits({}).visits[0].id;
  assert.throws(() => f.intercom.houseRecording(failed), /^Error: not_found: the visit has no file: no video: the recorder is off$/);
});

void runTests();
