// The share surface — the share-URL parse and the scan answer. Run: npx tsx spec/share.spec.ts
import assert from 'node:assert/strict';

import { SCHEME_HOST_APP_NATIVE_URL, SHARE_HOST, parseScanResult, parseShareUrl } from '../src/share.js';
import { runTests, test } from './helpers.js';

test('the share URL parses into the invite', () => {
  const i = parseShareUrl('http://share.yoosee.co/share/?Type=2&InviteCode=0827824e11d63752c446dae91f27ed60&SharerName=029889485&AppVersion=3014729&DeviceID=5474884728&Permission=1&ExpireTime=1668486268');
  assert.equal(SHARE_HOST, 'share.yoosee.co');
  assert.equal(i.schemeHostPath, 'http://share.yoosee.co/share/');
  assert.equal(i.type, '2');
  assert.equal(i.inviteCode, '0827824e11d63752c446dae91f27ed60');
  assert.equal(i.sharerName, '029889485');
  assert.equal(i.deviceId, '5474884728');
  assert.equal(i.permission, 1n);
  assert.equal(i.expireTime, 1668486268n);
});

test('the native scheme carries the same parameters', () => {
  const i = parseShareUrl('AppNativeUrl?Type=1&InviteCode=0827824e&DeviceID=05474&Permission=127&SharerName=%E8%94%A1%E5%BF%97%E5%8B%87&ExpireTime=1668850265');
  assert.equal(i.schemeHostPath, SCHEME_HOST_APP_NATIVE_URL);
  assert.equal(i.type, '1');
  assert.equal(i.deviceId, '05474');
  assert.equal(i.permission, 127n);
  assert.equal(i.sharerName, '蔡志勇');
  assert.equal(i.expireTime, 1668850265n);
});

test('the scan answer reads the device and its tokens', () => {
  const r = parseScanResult({ data: { devId: '5752186', remarkName: 'Домофон', tid: 't1', devToken: 'tok' } });
  assert.deepEqual(r, { deviceId: '5752186', remarkName: 'Домофон', tid: 't1', token: 'tok' });
  assert.equal(parseScanResult({ data: {} }), null, 'an empty answer is no device');
});

void runTests();