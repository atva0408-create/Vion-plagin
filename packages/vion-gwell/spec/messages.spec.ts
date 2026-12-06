// The modern message layer — the app's Kotlin enum values and the native JSON schemas of the HTTP proxy.
// Run: npx tsx spec/messages.spec.ts
import assert from 'node:assert/strict';

import {
  BUILT_IN_CMD,
  MESSAGE_DOMAIN,
  MODEL_CMD,
  buildHttpProxyResp,
  parseHttpProxyMsg,
} from '../src/messages.js';
import { runTests, test } from './helpers.js';

test('the built-in command table carries the app’s own values', () => {
  assert.equal(BUILT_IN_CMD.PLAYBACK_GET_LIST_V1, 0);
  assert.equal(BUILT_IN_CMD.SET_VIDEO_DEFINITION, 5);
  assert.equal(BUILT_IN_CMD.AP_NET_CONFIG, 6);
  assert.equal(BUILT_IN_CMD.PLAYBACK_GET_LIST_V2V3, 16);
  assert.equal(BUILT_IN_CMD.PLAYBACK_GET_DATE_LIST, 18);
  assert.equal(BUILT_IN_CMD.THUMBNAIL_CANCEL, 27);
  assert.equal(BUILT_IN_CMD.VIEWER_NUMBER_CHANGED, 48);
  assert.equal(BUILT_IN_CMD.CAMERA_STATE_CHANGE, 80);
  assert.equal(BUILT_IN_CMD.RES_QUERY_LIST, 112);
  assert.equal(BUILT_IN_CMD.RES_EVENT_NOTIFY, 121);
  assert.equal(BUILT_IN_CMD.INVALID, 255);
  const names = Object.keys(BUILT_IN_CMD);
  assert.equal(new Set(names).size, names.length, 'the names are unique');
  const values = Object.values(BUILT_IN_CMD);
  assert.equal(new Set(values).size, values.length, 'no two names share a value');
});

test('the domains and the thing-model commands are the app’s enums', () => {
  assert.deepEqual({ ...MESSAGE_DOMAIN }, { BUILT_IN: 0, USER: 1 });
  assert.deepEqual({ ...MODEL_CMD }, { WRITE_PROPERTY: 0, READ_PROPERTY: 1, TAKE_ACTION: 2, ADD_PROPERTY: 3, DELETE_PROPERTY: 4 });
});

test('the HTTP-proxy message parses from the native JSON', () => {
  const m = parseHttpProxyMsg(
    JSON.stringify({ msgId: 77, srcId: 5, code: 9997, receiveCmd: 21, sendCmd: 20, isAck: true, hasCheckPwd: false, msgData: '{"a":1}' }),
  );
  assert.equal(m.msgId, 77);
  assert.equal(m.srcId, 5);
  assert.equal(m.code, 9997);
  assert.equal(m.receiveCmd, 21);
  assert.equal(m.sendCmd, 20);
  assert.equal(m.isAck, true);
  assert.equal(m.hasCheckPwd, false);
  assert.equal(m.msgData, '{"a":1}');
  const bare = parseHttpProxyMsg(JSON.stringify({ msgId: 1, srcId: 2, code: 0, receiveCmd: 3 }));
  assert.equal(bare.sendCmd, undefined);
  assert.equal(bare.msgData, '');
});

test('the HTTP-proxy answer builds back to the native JSON', () => {
  const s = buildHttpProxyResp({ msgId: 9, msgType: 1, msgContent: 'ok' });
  assert.deepEqual(JSON.parse(s), { msgId: 9, msgType: 1, msgContent: 'ok' });
  const withEvent = buildHttpProxyResp({ msgId: 9, msgType: 2, msgContent: '', eventType: 3 });
  assert.deepEqual(JSON.parse(withEvent), { msgId: 9, msgType: 2, msgContent: '', eventType: 3 });
});

void runTests();