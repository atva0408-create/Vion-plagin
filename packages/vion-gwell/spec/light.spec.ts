// The light and the indication — the vocabulary tables and the encodings. Run: npx tsx spec/light.spec.ts
import assert from 'node:assert/strict';

import {
  ALARM_INTERVALS,
  AUTO_WHITE_LIGHT,
  COLOR_MODE,
  GARAGE_LIGHT_MODE,
  INDICATOR_ANIMATION,
  LIGHT_MODE,
  PROTECTION_PLAN_MODE,
  SCENE_MODE,
  SOUND_CONTROL,
  WHITE_LIGHT_BRIGHTNESS_MAX,
  WHITE_LIGHT_BRIGHTNESS_MIN,
  WHITE_LIGHT_BRIGHTNESS_RECOMMENDED,
  indicatorLightValue,
  multiSensorWord,
} from '../src/light.js';
import { runTests, test } from './helpers.js';

test('the light tables are the app’s own', () => {
  assert.deepEqual({ ...LIGHT_MODE }, { NOT_SUPPORT: 0, NORMAL: 1, SAVE_POWER_OLD: 2, SAVE_POWER_NEW: 3, M41_HAISI_MINI: 4 });
  assert.deepEqual({ ...INDICATOR_ANIMATION }, { NO_BLINK: -1, BLINK_500MS: 0, BLINK_1000MS: 1, BLINK_2000MS: 2 });
  assert.deepEqual({ ...COLOR_MODE }, { BLACK_WHITE: 0, COLORFUL: 1 });
  assert.deepEqual({ ...AUTO_WHITE_LIGHT }, { CLOSE_PLAN: 0, OPEN_PLAN: 2, NOT_SUPPORT: -1 });
  assert.deepEqual({ ...GARAGE_LIGHT_MODE }, { OFF: 0, NIGHT: 1, NIGHT_AND_PIR: 2, PIR: 3 });
  assert.deepEqual({ ...SCENE_MODE }, { AT_HOME: 1, GO_OUT: 2, SLEEP: 3 });
  assert.deepEqual({ ...PROTECTION_PLAN_MODE }, { NOT_SUPPORT: 0, OUT: 1, AT_HOME: 2 });
  assert.deepEqual([...ALARM_INTERVALS], [10, 60, 300, 600, 1800]);
  assert.deepEqual({ ...SOUND_CONTROL }, { RECORD: 'record', CAPTURE: 'capture', WORK_MODE: 'workMode', LAMP_LIGHT: 'lampligh' });
  assert.equal(WHITE_LIGHT_BRIGHTNESS_MIN, 0);
  assert.equal(WHITE_LIGHT_BRIGHTNESS_MAX, 100);
  assert.equal(WHITE_LIGHT_BRIGHTNESS_RECOMMENDED, 10);
});

test('the indicator value keeps the animation and flips the state', () => {
  assert.equal(indicatorLightValue(0, true), 2);
  assert.equal(indicatorLightValue(0, false), 1);
  assert.equal(indicatorLightValue(0x30, true), 0x32);
  assert.equal(indicatorLightValue(0x32, false), 0x31);
});

test('the multi-sensor word packs the count and the index', () => {
  assert.equal(multiSensorWord(3, 2), 0x0302);
  assert.equal(multiSensorWord(16, 255), 0x10ff);
});

void runTests();