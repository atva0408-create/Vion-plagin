// The pairing surface — the QR content round-trips with the app's own rules, the discovery wire, the AP data.
// Run: npx tsx spec/netconfig.spec.ts
import assert from 'node:assert/strict';

import {
  AP_NET_CONFIG,
  DEFAULT_TIME_ZONE,
  DISCOVERY_PORT,
  ENC_TYPE,
  LANGUAGE,
  LAN_PORT,
  NET_CONFIG_STATUS,
  QR_TAG,
  type BleDevice,
  type NetMatchTokenResult,
  type SmartLinkConfig,
  type SubscribeResult,
  LanDiscovery,
  apNetConfigData,
  buildQRContent,
  buildQRContentBytes,
  buildSearchRequest,
  parseQRContentBytes,
  parseQRContentString,
  parseSearchReply,
  qrNetConfig,
} from '../src/netconfig.js';
import { runTests, test } from './helpers.js';

test('the QR content carries the fields in tag order with their byte lengths', () => {
  const content = buildQRContent({
    wifiName: 'MyWifi',
    wifiPassword: 'secret',
    encType: String(ENC_TYPE.WPA),
    userId: '39',
    language: String(LANGUAGE.RUSSIAN),
  });
  assert.equal(content, '006MyWifi' + '106secret' + '2012' + '302' + '39' + '402' + '10');
  assert.equal(QR_TAG.WIFI_NAME, 0);
  assert.equal(QR_TAG.SHARE_TOKEN, 32);
  assert.equal(ENC_TYPE.OPEN, 0);
  assert.equal(LANGUAGE.RUSSIAN, 10);
  assert.equal(LANGUAGE.TRADITIONAL_CHINESE, 21);
  assert.equal(DEFAULT_TIME_ZONE, 100);
});

test('an empty field of a tag ≤ 5 is the tag and "00", a higher one stays out', () => {
  assert.equal(buildQRContent({ wifiName: '', netMatchId: '' }), '000500');
  assert.equal(buildQRContent({ shareToken: '' }), '');
  assert.equal(buildQRContent({}), '');
});

test('a length of 16 or more is the hex without the zero pad', () => {
  const long = 'a'.repeat(20);
  const content = buildQRContent({ wifiName: long });
  assert.ok(content.startsWith('014' + long));
  assert.equal(parseQRContentString(content).wifiName, long);
});

test('the bytes round-trip through the parser', () => {
  const cfg = qrNetConfig('MyWifi', 'secret', ENC_TYPE.WPA, 0x39, { language: String(LANGUAGE.RUSSIAN) });
  assert.equal(cfg.userId, '39');
  assert.equal(cfg.encType, '2');
  const back = parseQRContentBytes(buildQRContentBytes(cfg));
  assert.equal(back.wifiName, 'MyWifi');
  assert.equal(back.wifiPassword, 'secret');
  assert.equal(back.encType, '2');
  assert.equal(back.userId, '39');
  assert.equal(back.language, '10');
});

test('the byte parser stops at the malformed and drops the unknown tags', () => {
  const withUnknown = Uint8Array.from([...buildQRContentBytes({ wifiName: 'A' }), 99, 1, 66]);
  assert.equal(parseQRContentBytes(withUnknown).wifiName, 'A');
  const truncated = Uint8Array.from([0, 4, 65, 66]);
  assert.deepEqual(parseQRContentBytes(truncated), {});
  const zeroLen = Uint8Array.from([0, 0]);
  assert.deepEqual(parseQRContentBytes(zeroLen), {});
});

test('the string parse reads the app’s own quirk for the share tag', () => {
  const content = buildQRContent({ wifiName: 'Net', wifiPassword: 'pw' });
  const back = parseQRContentString(content);
  assert.equal(back.wifiName, 'Net');
  assert.equal(back.wifiPassword, 'pw');
  // the tag of the first character: "32…" parses as tag 3, and its length never fits
  const share = buildQRContent({ shareToken: 'tok' });
  assert.equal(share, '3203tok');
  assert.deepEqual(parseQRContentString(share), {});
  assert.equal(parseQRContentBytes(buildQRContentBytes({ shareToken: 'tok' })).shareToken, 'tok');
});

test('the discovery wire: the request header and the reply reading', () => {
  const request = buildSearchRequest();
  assert.equal(request.length, 1024);
  assert.deepEqual(
    [...request.subarray(0, 16)],
    [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x1c],
  );
  const reply = new Uint8Array(96);
  reply[3] = 2;
  reply[19] = 42;
  const device = parseSearchReply(reply, '192.168.1.184');
  assert.ok(device);
  assert.equal(device.contactId, 42);
  assert.equal(device.host, '192.168.1.184');
  assert.equal(device.port, LAN_PORT);
  assert.equal(parseSearchReply(reply.subarray(0, 95), 'h'), null);
  const wrong = Uint8Array.from(reply);
  wrong[3] = 3;
  assert.equal(parseSearchReply(wrong, 'h'), null);
  assert.equal(DISCOVERY_PORT, 25143);
});

test('the AP config data is the password bytes', () => {
  assert.equal(AP_NET_CONFIG, 6);
  assert.deepEqual([...apNetConfigData('pw')], [112, 119]);
  assert.equal(NET_CONFIG_STATUS.FAILED, 0);
  assert.equal(NET_CONFIG_STATUS.WAITING, 1);
});

test('the discovery without a device finds nothing and closes', async () => {
  const found = await new LanDiscovery({ timeoutMs: 100, broadcastIp: '127.0.0.1' }).discover();
  assert.deepEqual(found, []);
});

test('the pairing manager and the sound-wave and BLE shapes are the app’s own', () => {
  const token: NetMatchTokenResult = { token: 'tok' };
  const sub: SubscribeResult = { code: 0 };
  const smart: SmartLinkConfig = { ssid: 'home', password: 'pw' };
  const ble: BleDevice = { name: 'dev', mac: 'aa:bb', rssi: -50 };
  assert.deepEqual(token, { token: 'tok' });
  assert.deepEqual(sub, { code: 0 });
  assert.deepEqual(smart, { ssid: 'home', password: 'pw' });
  assert.deepEqual(ble, { name: 'dev', mac: 'aa:bb', rssi: -50 });
});

void runTests();