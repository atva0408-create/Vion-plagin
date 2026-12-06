// The audio — the vocabulary tables and the AGC gain. Run: npx tsx spec/audio.spec.ts
import assert from 'node:assert/strict';

import {
  AGC_INIT_MAX_GAIN,
  AGC_INIT_MIN_GAIN,
  AGC_INIT_MODE,
  AGC_MODE,
  AEC_MODE,
  AUDIO_10MS_PCM_LENGTH,
  AUDIO_20MS_PCM_LENGTH,
  AUDIO_BIT_WIDTH,
  AUDIO_CHANNELS,
  AUDIO_SAMPLE_RATE,
  AUDIO_SOURCE,
  CHECK_AEC_GAP,
  MAX_AEC_DELAY,
  MAX_AEC_ERROR,
  SUPPORTED_SAMPLE_RATES,
  VOIP_DSP,
  agcDbToGain,
} from '../src/audio.js';
import { runTests, test } from './helpers.js';

test('the audio tables are the app’s own', () => {
  assert.deepEqual({ ...AGC_MODE }, { ADAPTIVE_ANALOG: 0, ADAPTIVE_DIGITAL: 1, FIXED_DIGITAL: 2 });
  assert.deepEqual({ ...AUDIO_SOURCE }, { MIC: 1, VOICE_COMMUNICATION: 7 });
  assert.deepEqual({ ...AEC_MODE }, { PLAYER: 0, IOT_SDK: 1 });
  assert.equal(AUDIO_SAMPLE_RATE, 8000);
  assert.equal(AUDIO_CHANNELS, 1);
  assert.equal(AUDIO_BIT_WIDTH, 2);
  assert.equal(AUDIO_20MS_PCM_LENGTH, 320, '8 kHz mono 16-bit, 20 ms');
  assert.equal(AUDIO_10MS_PCM_LENGTH, 160);
  assert.deepEqual([...SUPPORTED_SAMPLE_RATES], [8000, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 192000]);
  assert.equal(MAX_AEC_DELAY, 50);
  assert.equal(MAX_AEC_ERROR, 2000);
  assert.equal(CHECK_AEC_GAP, 10_000);
  assert.equal(AGC_INIT_MIN_GAIN, 0);
  assert.equal(AGC_INIT_MAX_GAIN, 255);
  assert.equal(AGC_INIT_MODE, 3);
});

test('the AGC gain is 10^(dB/20)', () => {
  assert.equal(agcDbToGain(0), 1);
  assert.ok(Math.abs(agcDbToGain(6) - 1.9953) < 0.001);
  assert.ok(Math.abs(agcDbToGain(-6) - 0.5012) < 0.001);
});

test('the VOIP DSP knobs are the native’s own', () => {
  assert.deepEqual({ ...VOIP_DSP }, { NS: 'ns_enable', AGC: 'agc_enable', VAD: 'vad_enable', AEC: 'aec_enable' });
});

void runTests();