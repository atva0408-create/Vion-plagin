// The video and the picture — the vocabulary tables and the OSD helpers. Run: npx tsx spec/video.spec.ts
import assert from 'node:assert/strict';

import { DEF_HD, DEF_LD, DEF_SD } from '../src/mtp.js';
import {
  ANTI_FLICK,
  CARD_RECORD_TYPE,
  CLOUD_STORAGE,
  DEFINITION_RESOLUTION,
  FOCUS_ZOOM_MODE,
  MONITOR_DEFINITION,
  NIGHT_CONDITION,
  NIGHT_VIEW_MODE,
  RECORD_MODE,
  RECORD_QUALITY,
  RECORD_RESOLUTION,
  RES_FILE_STATE,
  STREAM_DEFINITION,
  VIDEO_DEFINITION,
  VIDEO_FORMAT,
  VIDEO_NIGHT_VIEW,
  osdIs24Hour,
  osdSupported,
} from '../src/video.js';
import { runTests, test } from './helpers.js';

test('the stream definitions are the wire’s own', () => {
  assert.deepEqual({ ...STREAM_DEFINITION }, { LD: DEF_LD, HD: DEF_HD, SD: DEF_SD });
  assert.equal(DEF_LD, 0);
  assert.equal(DEF_HD, 1);
  assert.equal(DEF_SD, 2);
  assert.deepEqual({ ...VIDEO_DEFINITION }, { LD: 1, SD: 2, HD: 3, AUTO: 5 });
  assert.deepEqual({ ...MONITOR_DEFINITION }, { LD: 10, SD: 11, HD: 12 });
  assert.equal(DEFINITION_RESOLUTION.HD.ipc, '1280×720');
  assert.equal(DEFINITION_RESOLUTION.LD.ipc, '320×180');
});

test('the quality and the resolution tables are the app’s own', () => {
  assert.deepEqual({ ...RECORD_QUALITY }, { TOP_SPEED: 0, FLUENT: 1, STANDARD: 2, HIGH: 3, SUPER: 4 });
  assert.deepEqual({ ...CARD_RECORD_TYPE }, { SD: 1, HD: 2 });
  assert.deepEqual({ ...RECORD_RESOLUTION }, { FHD: 0, HD: 1, LD: 2, NOT_SUPPORT: -1 });
  assert.deepEqual({ ...RECORD_MODE }, { MANUAL: 0, SCHEDULE: 1, ALARM: 2 });
  assert.deepEqual({ ...FOCUS_ZOOM_MODE }, { NONE: 0, ZOOM_ONLY: 1, FOCUS_ONLY: 2, BOTH: 3 });
});

test('the night view, the anti-flicker and the video format are the app’s own', () => {
  assert.deepEqual({ ...NIGHT_VIEW_MODE }, {
    UN_SINGLE: 0,
    BLACK: 1,
    COLOR: 2,
    AUTO: 3,
    CLOSE: 4,
    SUPPORT_BLACK: 8,
    SUPPORT_COLOR: 9,
    SUPPORT_AUTO: 10,
    SUPPORT_CLOSE: 11,
    SUPPORT_CONDITION: 12,
    BLACK_LIGHT_DEVICE: 13,
  });
  assert.deepEqual({ ...NIGHT_CONDITION }, { LOW_LIGHT: 5, EXTREMELY_WEAK_LIGHT: 6 });
  assert.deepEqual({ ...VIDEO_NIGHT_VIEW }, { AUTO: 0, CLOSE: 1, OPEN: 2 });
  assert.deepEqual({ ...ANTI_FLICK }, { CLOSE: 1, HZ_50: 2, HZ_60: 3 });
  assert.deepEqual({ ...VIDEO_FORMAT }, { NTSC: 0, PAL: 1 });
  assert.deepEqual({ ...RES_FILE_STATE }, { UN_SUPPORT: 0, SUPPORT_BUT_CLOSE: 1, CLOSE: 2, OPEN: 3 });
  assert.deepEqual({ ...CLOUD_STORAGE }, { NO_CLOUD: 0, ALL_DAY: 1, EVENT: 2, FREE: 3 });
});

test('the OSD format bits read the way the app reads them', () => {
  assert.ok(osdSupported(1), 'bit 0 is the OSD support');
  assert.ok(!osdSupported(2));
  assert.ok(osdIs24Hour(4), 'bit 1 is 0 — the 24-hour format');
  assert.ok(!osdIs24Hour(2), 'bit 1 is 1 — the 12-hour format');
});

void runTests();