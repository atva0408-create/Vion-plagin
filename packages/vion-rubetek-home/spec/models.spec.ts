// The models of the two clouds — the parsers against the raw records the probes saved. Run: npx tsx spec/models.spec.ts
import assert from 'node:assert/strict';

import { parseCamera, parseHouse, parseHouseDevice, parseIntercom, parseIotDevice, parseUser } from '../src/models.js';
import { runTests, test } from './helpers.js';

test('the house turns its location into the address', () => {
  const h = parseHouse({ id: 'h1', name: 'My home', iot_locked_id: 'iot1', location: { address: { city: 'Kazan', street: 'Lenina', house: '5' } } });
  assert.deepEqual(h, { id: 'h1', name: 'My home', iotLockedId: 'iot1', address: 'Kazan, Lenina, 5' });
  const bare = parseHouse({ id: 'h2', name: 'Bare' });
  assert.equal(bare.address, undefined);
  assert.equal(bare.iotLockedId, undefined);
});

test('the user reads its profile', () => {
  const u = parseUser({ id: 'u1', phone: '+79000000000', last_name: 'Last', first_name: 'First', middle_name: 'Middle' });
  assert.deepEqual(u, { id: 'u1', phone: '+79000000000', lastName: 'Last', firstName: 'First', middleName: 'Middle' });
});

test('the IOT device takes its name from the parameters and its activity from the state', () => {
  const d = parseIotDevice({
    id: 'd1',
    natural_id: '16304',
    type: 'gas_sensor',
    updated_at: '2025-12-16T23:09:25Z',
    parameters: { name: 'Датчик газа', room: 'кухня' },
    state: { status: 'ok', current_value: '0', units: '', last_activity: '2026-12-01T10:00:00Z', battery: 0.9 },
  });
  assert.equal(d.name, 'Датчик газа');
  assert.equal(d.room, 'кухня');
  assert.equal(d.naturalId, '16304');
  assert.equal(d.lastActivity, '2026-12-01T10:00:00Z');
  assert.equal(d.state.status, 'ok');
  assert.equal(d.state.battery, 0.9);
});

test('the camera takes its urls and the status from the state, offline by default', () => {
  const c = parseCamera({
    id: 'c1',
    natural_id: 5752186,
    type: 'cam',
    parameters: { name: 'Домофон' },
    state: { rtsp_url: 'rtsp://cloud', live_snapshot_url: 'http://snap', status: 'online' },
  });
  assert.equal(c.name, 'Домофон');
  assert.equal(c.rtspUrl, 'rtsp://cloud');
  assert.equal(c.liveSnapshotUrl, 'http://snap');
  assert.equal(c.status, 'online');
  assert.equal(c.naturalId, 5752186);
  const bare = parseCamera({ id: 'c2', natural_id: '7', type: 'cam' });
  assert.equal(bare.status, 'offline');
  assert.equal(bare.rtspUrl, undefined);
  assert.equal(bare.naturalId, 7);
});

test('the intercom shows the custom name and keeps the real one', () => {
  const i = parseIntercom({
    id: 3,
    intercom_id: 8,
    ble_allowed: false,
    is_ble: true,
    name: 'Intercom',
    status: 'online',
    webrtc_supported: true,
    user_settings: { custom_name: 'Входная дверь' },
  });
  assert.equal(i.name, 'Входная дверь');
  assert.equal(i.realName, 'Intercom');
  assert.equal(i.isBle, true);
  const plain = parseIntercom({ id: 4, intercom_id: 9, name: 'Plain', status: 'offline', webrtc_supported: false });
  assert.equal(plain.name, 'Plain');
  assert.equal(plain.realName, undefined);
});

test('the CCC house record keeps every field the list answers', () => {
  const d = parseHouseDevice({
    id: 'ebade404',
    natural_id: '5752186',
    class: 'cam',
    type: 'rubetek-chinacloud-camera',
    created_at: '2026-12-01T10:21:07Z',
    updated_at: '2026-12-04T18:58:29Z',
    name: 'Домофон RV-3430',
    room: 'корредор',
    hidden: false,
    favorite: false,
    disabled: false,
    online: false,
    local_cc_id: '8',
    parent_id: 'ac9b0446e669',
    custom_data: { alarm: true, model: 'RV-3430' },
    state: {},
  });
  assert.equal(d.deviceClass, 'cam');
  assert.equal(d.naturalId, '5752186');
  assert.equal(d.name, 'Домофон RV-3430');
  assert.equal(d.online, false);
  assert.equal(d.parentId, 'ac9b0446e669');
  assert.equal(d.localCcId, '8');
  assert.deepEqual(d.customData, { alarm: true, model: 'RV-3430' });
  const empty = parseHouseDevice(null);
  assert.equal(empty.id, '');
  assert.deepEqual(empty.customData, {});
});

void runTests();