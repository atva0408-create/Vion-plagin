// Voice activity by loudness for narrow-band sound (src/energy.ts). Run: npx tsx spec/energy.spec.ts
import assert from 'node:assert/strict';

import { EnergyVoiceActivity } from '../src/energy.js';
import { runTests, test } from './helpers.js';

const RATE = 16_000;
let seed = 7;
const noise = () => {
  seed = (seed * 16807) % 2147483647;
  return seed / 2147483647 - 0.5;
};
const db = (level: number) => 10 ** (level / 20);

/** White noise at a level (dBFS of its RMS) for some seconds; a hum (a sine) under it when asked. */
function sound(seconds: number, levelDb: number, hum?: { hz: number; levelDb: number }): Float32Array {
  const out = new Float32Array(Math.round(seconds * RATE));
  const a = db(levelDb) * Math.sqrt(12);
  for (let i = 0; i < out.length; i++) {
    out[i] = a * noise() + (hum ? db(hum.levelDb) * Math.SQRT2 * Math.sin((2 * Math.PI * hum.hz * i) / RATE) : 0);
  }
  return out;
}

/** Speech-like: noise at the level, its loudness going up and down four times a second (syllables). */
function speech(seconds: number, levelDb: number): Float32Array {
  const out = sound(seconds, levelDb);
  for (let i = 0; i < out.length; i++) out[i]! *= 0.6 + 0.4 * Math.abs(Math.sin((2 * Math.PI * 2 * i) / RATE));
  return out;
}

function feed(vad: EnergyVoiceActivity, ...parts: Float32Array[]): Float32Array[] {
  const out: Float32Array[] = [];
  for (const part of parts) {
    // in the chunks ffmpeg gives: about 100 ms, not on frame boundaries
    for (let i = 0; i < part.length; i += 1537) {
      vad.accept(part.subarray(i, i + 1537));
      for (let u = vad.utterance(); u; u = vad.utterance()) out.push(u);
    }
  }
  vad.flush();
  for (let u = vad.utterance(); u; u = vad.utterance()) out.push(u);
  return out;
}

test('a phrase over the hallway\'s noise is one utterance, with a little before it, without the silence after it', () => {
  const vad = new EnergyVoiceActivity();
  const heard = feed(vad, sound(3, -55), speech(1.2, -28), sound(2, -55));
  assert.equal(heard.length, 1);
  const seconds = heard[0]!.length / RATE;
  assert.ok(seconds >= 1.2 && seconds <= 1.7, `1.2 s of speech and up to 0.3 s before it: ${seconds}`);
});

test('a quiet voice the recognizer still reads (the visitor at an RV-3430, about -30 dBFS) is heard', () => {
  const vad = new EnergyVoiceActivity();
  assert.equal(feed(vad, sound(3, -48), speech(1.5, -33), sound(1.5, -48)).length, 1);
});

test('a steady hum is the floor, not speech; a phrase over it is heard', () => {
  const hum = { hz: 100, levelDb: -30 };
  const vad = new EnergyVoiceActivity();
  assert.equal(feed(vad, sound(6, -60, hum)).length, 0, 'the hum alone');
  const again = new EnergyVoiceActivity();
  // a voice 15 dB over the hum: 10 dB over the floor is where an utterance starts
  const heard = feed(again, sound(3, -60, hum), speech(1, -14), sound(2, -60, hum));
  assert.equal(heard.length, 1, 'the phrase over it');
});

test('a click is no utterance; nothing starts before the floor is known', () => {
  const vad = new EnergyVoiceActivity();
  assert.equal(feed(vad, sound(3, -55), sound(0.1, -15), sound(2, -55)).length, 0, 'a 100 ms click');
  const early = new EnergyVoiceActivity();
  assert.equal(feed(early, sound(0.1, -20)).length, 0, 'loud from the first frame: no floor yet');
});

test('a long loud sound comes out in pieces of at most 8 s: the recognizer is never given more', () => {
  const vad = new EnergyVoiceActivity();
  const heard = feed(vad, sound(3, -60), speech(20, -20), sound(2, -60));
  assert.ok(heard.length >= 2, `pieces: ${heard.length}`);
  for (const piece of heard) assert.ok(piece.length / RATE <= 8.01, `a piece of ${piece.length / RATE} s`);
  const total = heard.reduce((sum, piece) => sum + piece.length, 0) / RATE;
  assert.ok(total >= 19, `all of the 20 s is heard, in pieces: ${total}`);
});

test('two phrases with a pause are two utterances; speaking() is true only inside one', () => {
  const vad = new EnergyVoiceActivity();
  const heard: Float32Array[] = [];
  const parts = [sound(3, -55), speech(1, -25), sound(1.5, -55), speech(1, -25), sound(2, -55)];
  let spokeInside = false;
  for (const part of parts) {
    vad.accept(part);
    if (part.length === RATE) spokeInside ||= vad.speaking();
    for (let u = vad.utterance(); u; u = vad.utterance()) heard.push(u);
  }
  vad.flush();
  for (let u = vad.utterance(); u; u = vad.utterance()) heard.push(u);
  assert.equal(heard.length, 2);
  assert.ok(spokeInside, 'speaking while a phrase goes on');
  assert.equal(vad.speaking(), false, 'not after the end');
});

test('a loudness that never stops (a vacuum cleaner) becomes the floor after half a minute; a voice over it is heard', () => {
  const vad = new EnergyVoiceActivity();
  const heard = feed(vad, sound(3, -60), sound(40, -30), speech(1.5, -14), sound(2, -30));
  const last = heard.at(-1)!;
  assert.ok(heard.length <= 6, `the noise is not heard on and on: ${heard.length} pieces`);
  assert.ok(last.length / RATE >= 1.2 && last.length / RATE <= 2, `the voice over it is the last one: ${last.length / RATE} s`);
});

void runTests();
