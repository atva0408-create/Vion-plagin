// NIKA at the door, the intercom's side: the agent's phrases in her voice, the server's voice whenever she cannot say one
// (and she is asked again for the next), her sound as samples; the visit for the house with the panel camera's streams;
// the voice as a setting. Run: npx tsx spec/voice.spec.ts
import assert from 'node:assert/strict';

import { SPEECH_PEAK, louder } from '@vionvision/speech';

import { FakeClock, runTests, test } from '../../packages/vion-speech/spec/helpers.js';
import { cameraStreams, houseEvent } from '../src/house.js';
import { DEFAULT_SETTINGS, checkSettings, withDefaults } from '../src/settings.js';
import { PhraseCache, panelSound, pcmAudio, sipSound } from '../src/sound.js';

import type { Audio, SpeechEngine } from '@vionvision/speech';
import type { DoorNotice } from '../src/intercom.js';
import type { Panel } from '../src/types.js';

/** A phrase as a voice makes it: a tone told apart by the text's length, the server's positive, hers negative. */
const sound = (text: string, sign: number, sampleRate: number): Audio => ({
  samples: Float32Array.from({ length: 400 }, (_, i) => sign * 0.3 * Math.sin(i * (0.05 + text.length * 0.01))),
  sampleRate,
});
const serverSound = (text: string) => sound(text, 1, 16000);
const herSound = (text: string) => sound(text, -1, 8000);
/** The phrase as the cache keeps it: made loud for the panel's speaker. */
const kept = (audio: Audio): Audio => ({ samples: louder(audio.samples, audio.sampleRate), sampleRate: audio.sampleRate });
const serverVoice = (text: string) => kept(serverSound(text));
const herVoice = (text: string) => kept(herSound(text));

/** `nikaFails`: true fails her as «offline», a text fails her with it (her plugin's refusal). */
function rig(
  nikaFails: () => boolean | string = () => false,
  timing?: { nikaTimeoutMs: number; nikaPauseMs: number; now: () => number; busyWaitMs?: number; busyRetryMs?: number },
  nikaHangs = () => false,
) {
  const asked = { server: [] as string[], nika: [] as string[], purposes: [] as string[] };
  const warnings: string[] = [];
  const engine = {
    synthesize: async (text: string) => {
      asked.server.push(text);
      return serverSound(text);
    },
  } as unknown as SpeechEngine;
  const cache = new PhraseCache(
    engine,
    async (text, _language, purpose) => {
      asked.nika.push(text);
      asked.purposes.push(purpose);
      if (nikaHangs()) return new Promise<Audio>(() => undefined);
      const failure = nikaFails();
      if (failure) throw new Error(failure === true ? 'offline' : failure);
      return herSound(text);
    },
    (message) => warnings.push(message),
    timing,
  );
  return { cache, asked, warnings };
}

test("the agent in NIKA's voice: her phrase, kept like the server's, apart from the server's", async () => {
  const { cache, asked } = rig();
  assert.deepEqual(await cache.get('Здравствуйте!', 'ru', 1, 'nika'), herVoice('Здравствуйте!'));
  assert.deepEqual(await cache.get('Здравствуйте!', 'ru', 1.2, 'nika'), herVoice('Здравствуйте!'), 'her voice has no speed: the same phrase');
  assert.deepEqual(asked.nika, ['Здравствуйте!'], 'asked once');
  assert.deepEqual(await cache.get('Здравствуйте!', 'ru', 1, 'vion'), serverVoice('Здравствуйте!'), 'the server voice is its own phrase');
  assert.deepEqual(await cache.get('Минуту', 'ru', 1), serverVoice('Минуту'), 'no voice given: the server');
  assert.deepEqual(asked.nika, ['Здравствуйте!'], 'the server voice never asks her');
});

test('NIKA cannot say a phrase: the server says it, with a warning; she is not asked for a minute, then again', async () => {
  let off = true;
  let now = 0;
  const { cache, asked, warnings } = rig(() => off, { nikaTimeoutMs: 1_000, nikaPauseMs: 60_000, now: () => now });
  assert.deepEqual(await cache.get('Минуту', 'ru', 1, 'nika'), serverVoice('Минуту'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /offline; the agent speaks in the server's voice for 60 s/);
  off = false;
  now = 59_999;
  assert.deepEqual(await cache.get('Да', 'ru', 1, 'nika'), serverVoice('Да'), 'not asked within the minute');
  assert.deepEqual(asked.nika, ['Минуту']);
  assert.equal(warnings.length, 1, 'one warning for the minute, not one a phrase');
  now = 60_000;
  assert.deepEqual(await cache.get('Минуту', 'ru', 1, 'nika'), herVoice('Минуту'), 'her failure was not kept');
  assert.deepEqual(asked.nika, ['Минуту', 'Минуту']);
});

test('NIKA busy saying something of her own: she is asked again until she is free, the phrase is hers, no warning', async () => {
  let busyFor = 3;
  const { cache, asked, warnings } = rig(() => (busyFor-- > 0 ? 'Ника: busy: Ника говорит' : false), {
    nikaTimeoutMs: 1_000,
    nikaPauseMs: 60_000,
    now: () => 0,
    busyWaitMs: 100,
    busyRetryMs: 10,
  });
  assert.deepEqual(await cache.get('Привет, я Ника', 'ru', 1, 'nika'), herVoice('Привет, я Ника'));
  assert.equal(asked.nika.length, 4, 'three busy answers, then her phrase');
  assert.deepEqual([asked.server, warnings], [[], []]);
});

test('NIKA busy for longer than the wait: this phrase in the server voice, and she is asked again for the next one', async () => {
  let busy = true;
  const { cache, asked, warnings } = rig(() => (busy ? 'Ника: busy: Ника говорит' : false), {
    nikaTimeoutMs: 1_000,
    nikaPauseMs: 60_000,
    now: () => 0,
    busyWaitMs: 60,
    busyRetryMs: 10,
  });
  const started = Date.now();
  assert.deepEqual(await cache.get('Минуту', 'ru', 1, 'nika'), serverVoice('Минуту'));
  assert.ok(Date.now() - started >= 50, `waited ${Date.now() - started} ms`);
  assert.equal(asked.nika.length, 7, 'asked at once, then every 10 ms for 60 ms');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /busy: Ника говорит for 0\.1 s; this phrase in the server's voice/);
  busy = false;
  assert.deepEqual(await cache.get('Да', 'ru', 1, 'nika'), herVoice('Да'), 'busy is no failure: no pause of a minute');
});

test('a NIKA that never answers is waited for no longer than the timeout; her phrases made before are still hers', async () => {
  let hangs = false;
  const { cache, warnings } = rig(() => false, { nikaTimeoutMs: 50, nikaPauseMs: 60_000, now: () => 0 }, () => hangs);
  assert.deepEqual(await cache.get('Здравствуйте!', 'ru', 1, 'nika'), herVoice('Здравствуйте!'));
  hangs = true;
  const started = Date.now();
  assert.deepEqual(await cache.get('Минуту', 'ru', 1, 'nika'), serverVoice('Минуту'));
  assert.ok(Date.now() - started < 1_000, `waited ${Date.now() - started} ms`);
  assert.match(warnings[0], /no phrase in 0 s/);
  assert.deepEqual(await cache.get('Здравствуйте!', 'ru', 1, 'nika'), herVoice('Здравствуйте!'), 'the greeting she made is kept in her voice');
});

test("every phrase of the agent is kept made loud for the panel's speaker at its own rate, the server's and hers", async () => {
  const quiet = (level: number, sampleRate: number): Audio => ({
    samples: Float32Array.from({ length: sampleRate / 5 }, (_, i) => level * Math.sin(i * 0.3) * Math.sin(i * 0.011)),
    sampleRate,
  });
  const engine = { synthesize: async () => quiet(0.2, 16000) } as unknown as SpeechEngine;
  const cache = new PhraseCache(engine, async () => quiet(0.25, 8000));
  assert.deepEqual(await cache.get('Да', 'ru', 1), { samples: louder(quiet(0.2, 16000).samples, 16000), sampleRate: 16000 }, 'the server voice');
  assert.deepEqual(await cache.get('Да', 'ru', 1, 'nika'), { samples: louder(quiet(0.25, 8000).samples, 8000), sampleRate: 8000 }, 'her voice');
  const peak = (audio: Audio) => Math.max(...[...audio.samples].map(Math.abs));
  assert.ok(peak(await cache.get('Да', 'ru', 1, 'nika')) <= SPEECH_PEAK + 1e-6);
});

test("a panel's sound and a SIP call's sound speak in the voice the setting gives at the moment of the phrase", async () => {
  const { cache, asked } = rig();
  let voice: 'vion' | 'nika' = 'nika';
  const common = { engine: {} as SpeechEngine, cache, clock: new FakeClock(0), language: () => 'ru' as const, speed: () => 1 };
  const panel = (over = {}) => panelSound({ ...common, voice: () => voice, camera: {} as never, speaker: {} as never, ffmpegPath: async () => 'ffmpeg', ...over });
  const sip = sipSound({ ...common, voice: () => voice, call: () => undefined });
  await panel().prepare('Да');
  await sip.prepare('Нет');
  voice = 'vion';
  await panel().prepare('Ой');
  await sip.prepare('Ага');
  await panel({ voice: undefined }).prepare('Эх');
  assert.deepEqual(asked, { nika: ['Да', 'Нет'], server: ['Ой', 'Ага', 'Эх'], purposes: ['door', 'door'] });
});

test("the owner's words go to her as the owner's, and are kept apart from the agent's same words", async () => {
  const common = { engine: {} as SpeechEngine, clock: new FakeClock(0), language: () => 'ru' as const, speed: () => 1, voice: () => 'nika' as const };
  const ios = {
    panel: (cache: PhraseCache) => panelSound({ ...common, cache, camera: {} as never, speaker: {} as never, ffmpegPath: async () => 'ffmpeg' }),
    sip: (cache: PhraseCache) => sipSound({ ...common, cache, call: () => undefined }),
  };
  for (const [name, io] of Object.entries(ios)) {
    const { cache, asked } = rig();
    await io(cache).prepare('Оставьте у двери квартиры', 'owner');
    await io(cache).prepare('Оставьте у двери квартиры', 'door');
    await io(cache).prepare('Минуту');
    assert.deepEqual(asked.purposes, ['owner', 'door', 'door'], `${name}: the owner's, then the agent's same words, then no purpose: the agent's`);
  }
});

test('her sound: PCM s16le read right from a view at an odd offset, as the RPC may hand it', () => {
  const backing = new Uint8Array(1 + 6);
  const view = new DataView(backing.buffer);
  [16384, -32768, 32767].forEach((value, i) => view.setInt16(1 + i * 2, value, true));
  const audio = pcmAudio(backing.subarray(1), 8000);
  assert.equal(audio.sampleRate, 8000);
  assert.deepEqual([...audio.samples], [0.5, -1, 32767 / 32768]);
  assert.equal(pcmAudio(new Uint8Array(3), 8000).samples.length, 1, 'a byte left over is no sample');
});

const source = (name: string) => ({ urls: { rtsp: { base: `rtsp://127.0.0.1:8554/${name}?video&audio&timeout=15` } } });

test("the panel camera's streams by their go2rtc names, Cyrillic as the server writes them", () => {
  const camera = { id: 'cam1', name: 'Вызывная панель', highResolutionSource: source('cui_вызывная_панель_main'), lowResolutionSource: source('cui_вызывная_панель_sub') };
  assert.deepEqual(cameraStreams(camera), { main: 'cui_вызывная_панель_main', sub: 'cui_вызывная_панель_sub' });
  assert.deepEqual(cameraStreams({ ...camera, highResolutionSource: undefined, streamSource: source('cui_x_main'), lowResolutionSource: source('cui_x_main') }), { main: 'cui_x_main' }, 'one stream only');
  assert.deepEqual(cameraStreams({ id: 'c', name: 'c', highResolutionSource: { urls: { rtsp: { base: 'not a url' } } } }), {});
  assert.deepEqual(cameraStreams({ id: 'c', name: 'c' }), {});
});

test('the visit for the house: the ring with its camera, snapshot and who; an answer and an end carry what they are', () => {
  const panel = { id: 'p1', name: 'Калитка', cameraId: 'cam1' } as Panel;
  const camera = { id: 'cam1', name: 'Калитка', highResolutionSource: source('cui_калитка_main') };
  const ring: DoorNotice = { kind: 'ring', visitId: 'v1', at: Date.UTC(2026, 11, 5, 0, 41, 28), panel, snapshot: Uint8Array.of(255, 216), who: ['Виолетта'], mode: 'home', rung: true };
  assert.deepEqual(houseEvent(ring, camera), {
    kind: 'ring',
    visit: 'v1',
    at: '2026-12-05T00:41:28.000Z',
    panel: { id: 'p1', name: 'Калитка' },
    camera: { id: 'cam1', name: 'Калитка', streams: { main: 'cui_калитка_main' } },
    snapshot: { mimeType: 'image/jpeg', data: Uint8Array.of(255, 216) },
    who: ['Виолетта'],
    known: true,
    mode: 'home',
    rung: true,
  });
  const stranger = houseEvent({ ...ring, who: undefined, snapshot: undefined }, undefined);
  assert.equal(stranger.known, false);
  assert.equal('who' in stranger || 'snapshot' in stranger || 'camera' in stranger, false);
  assert.deepEqual(houseEvent({ kind: 'answered', visitId: 'v1', at: 0, panel, by: 'agent' }, camera).by, 'agent');
  const ended = houseEvent({ kind: 'ended', visitId: 'v1', at: 0, panel, outcome: 'opened' }, camera);
  assert.equal(ended.outcome, 'opened');
  assert.equal('known' in ended, false, 'known goes with the ring only');
  const summary = houseEvent({ kind: 'summary', visitId: 'v1', at: 0, panel, outcome: 'agent', title: 'Курьер Ozon', summary: 'Оставил посылку у калитки.', spoke: true }, camera);
  assert.deepEqual([summary.kind, summary.title, summary.summary, summary.spoke], ['summary', 'Курьер Ozon', 'Оставил посылку у калитки.', true]);
  assert.equal(houseEvent({ kind: 'summary', visitId: 'v1', at: 0, panel, spoke: false }, camera).spoke, false, 'said that the visitor said nothing');
});

test("the agent's voice is a setting: the server's by default, NIKA's when chosen, nothing else", () => {
  assert.equal(DEFAULT_SETTINGS.agent.voice, 'vion');
  assert.equal(withDefaults({ agent: { enabled: true } as never }).agent.voice, 'vion', 'settings stored before the voice existed');
  const chosen = checkSettings(DEFAULT_SETTINGS, { agent: { voice: 'nika' } });
  assert.equal(chosen.value?.agent.voice, 'nika');
  assert.equal(chosen.value?.agent.speed, DEFAULT_SETTINGS.agent.speed, 'nothing else changes');
  assert.deepEqual(checkSettings(DEFAULT_SETTINGS, { agent: { voice: 'alice' } }).errors, ['agent.voice: vion or nika']);
});

void runTests();
