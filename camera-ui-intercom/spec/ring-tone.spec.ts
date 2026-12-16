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

// Two groups separated by three masked pulses still belong to one physical ring.
const detector = new RingTone(rate);
const signal = new Float32Array(rate * 3);
for (let i = 0; i < rate * 0.6; ++i) signal[i] = Math.sin((i * 435 * 2 * Math.PI) / rate) * 0.02;
const silence = new Float32Array(rate * 3);
const sequence = [signal, signal, silence, silence, silence, signal, signal];
assert.deepEqual(sequence.map((s) => detector.push(s)), [false, true, false, false, false, false, false]);
detector.push(new Float32Array(rate * 20));
assert.equal(detector.push(signal), false);
assert.equal(detector.push(signal), true, 'a later visitor rings again');
console.log('RV-3430 two pulses, repeats, isolated sounds and other frequencies OK');
