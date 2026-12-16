import assert from 'node:assert/strict';

import { RingTone } from '../src/ring-tone.js';

const rate = 16000;
function count(frequency: number, cycles: number, period = 3, length = 0.7): number {
  const tone = new RingTone(rate);
  let calls = 0;
  const samples = new Float32Array(Math.round(cycles * period * rate));
  for (let i = 0; i < samples.length; i++) {
    if ((i / rate) % period < length) samples[i] = 0.012 * Math.sin((i * frequency * 2 * Math.PI) / rate);
    samples[i] += 0.003 * Math.sin((i * 181 * 2 * Math.PI) / rate);
  }
  for (let i = 0; i < samples.length; i += 883) if (tone.push(samples.subarray(i, i + 883))) calls++;
  return calls;
}

assert.equal(count(435, 15), 1);
assert.equal(count(435, 2, 3, 0.3), 1, 'speech can mask all but three frames of each pulse');
assert.equal(count(436, 2, 2.5), 1);
assert.equal(count(435, 1), 0);
assert.equal(count(435, 5, 3, 3), 0);
assert.equal(count(435, 5, 1), 0);
assert.equal(count(435, 4, 3, 0.15), 0);
assert.equal(count(828, 4), 0);
assert.equal(count(460, 4), 0);
assert.equal(count(440, 4), 0);
assert.equal(count(470, 4), 0);

// A short onset near the edge of the old pass band and a louder, higher tail.
// Neither frequency by itself is sufficient to identify this form of the call.
function twoPitch(offsetMs: number, from = 438, to = 470, period = 3, delay = 0.3): number {
  const detector = new RingTone(rate);
  const pcm = new Float32Array(rate * 13);
  for (let i = 0; i < pcm.length; i++) {
    const time = i / rate - offsetMs / 1000;
    if (time < 0) continue;
    const at = time % period;
    const note = at < 0.3 ? from : at >= delay && at < delay + 0.4 ? to : 0;
    if (note) pcm[i] = Math.sin(2 * Math.PI * note * time) * (at < 0.3 ? 0.008 : 0.012);
    pcm[i] += 0.0015 * Math.sin(2 * Math.PI * 250 * time);
  }
  let visits = 0;
  for (let i = 0; i < pcm.length; i += 1783) {
    if (detector.push(pcm.subarray(i, i + 1783))) visits++;
  }
  return visits;
}

for (let offset = 0; offset < 100; offset += 5) {
  assert.equal(twoPitch(offset), 1, `one visit for repeated rising notes at ${offset} ms`);
}
assert.equal(twoPitch(0, 438, 0), 0, 'the onset alone cannot call');
assert.equal(twoPitch(0, 440, 470), 0, 'a neighboring note cannot replace the onset');
assert.equal(twoPitch(0, 470, 438), 0, 'reversed notes');
assert.equal(twoPitch(0, 438, 480), 0, 'wrong tail');
assert.equal(twoPitch(0, 438, 470, 1.5), 0, 'wrong cadence');
assert.equal(twoPitch(0, 438, 470, 3, 1.2), 0, 'unrelated notes');
assert.equal(twoPitch(0, 438, 470, 15), 0, 'a single pair cannot call');

// A partly obscured ring can have two short groups of clear tone in each second-long pulse.
function interruptedPulse(startMs: number, lengthMs: number, masked = false): Float32Array {
  const result = new Float32Array(rate * 3);
  for (let i = 0; i < result.length; ++i) {
    const time = i / rate;
    const ms = time * 1000 - startMs;
    if (ms < 0 || ms >= lengthMs || (masked && ms >= 200 && ms < 450)) continue;
    result[i] = Math.sin(time * 435 * 2 * Math.PI) * 0.02;
  }
  return result;
}

for (let offset = 0; offset < 100; offset += 5) {
  const decoder = new RingTone(rate);
  const split = interruptedPulse(offset, 680, true);
  assert.equal(decoder.push(split), false);
  assert.equal(decoder.push(split), true, `recognize a masked second pulse at ${offset} ms`);
  const quietEnd = interruptedPulse(offset, 200);
  for (let i = 0; i < 6; i++) assert.equal(decoder.push(quietEnd), false);
  assert.equal(decoder.push(split), false);
  assert.equal(decoder.push(split), false, 'do not redial when the same ring becomes clear again');
  const short = new RingTone(rate);
  const beep = interruptedPulse(offset, 150);
  assert.equal(short.push(beep), false);
  assert.equal(short.push(beep), false);
}

// Two groups separated by three masked pulses still belong to one physical ring.
const detector = new RingTone(rate);
const signal = new Float32Array(rate * 3);
for (let i = 0; i < rate * 0.6; ++i) signal[i] = Math.sin((i * 435 * 2 * Math.PI) / rate) * 0.02;
const silence = new Float32Array(rate * 3);
const sequence = [signal, signal, silence, silence, silence, signal, signal];
assert.deepEqual(
  sequence.map((s) => detector.push(s)),
  [false, true, false, false, false, false, false],
);
detector.push(new Float32Array(rate * 20));
assert.equal(detector.push(signal), false);
assert.equal(detector.push(signal), true, 'a later visitor rings again');
console.log('RV-3430 two pulses, repeats, isolated sounds and other frequencies OK');
