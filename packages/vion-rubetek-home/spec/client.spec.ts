// The client over the fake cloud: the CCC and IOT endpoints, the token refresh on the 401, the watch. Run: npx tsx spec/client.spec.ts
import assert from 'node:assert/strict';

import { MemoryStore, RubetekHomeClient, type RubetekTokens } from '../src/index.js';
import type { IotDevice } from '../src/models.js';
import { fakeCloud, json } from './fake.js';
import { runTests, test } from './helpers.js';

const tokens = (): RubetekTokens => ({ device_id: 'dev-1', access_token: 'ccc-1', refresh_token: 'ccc-r1', iot_access_token: 'iot-1' });

test('the CCC endpoints carry the access token and the app headers', async () => {
  const cloud = fakeCloud({
    'GET /v5/user': (_s, res) => json(res, 200, { id: 'u1', phone: '+7', last_name: 'L', first_name: 'F', middle_name: 'M' }),
    'GET /v6/houses': (_s, res) => json(res, 200, [{ id: 'h1', name: 'My home', location: { address: { city: 'Kazan' } } }]),
  });
  const base = await cloud.start();
  const client = await RubetekHomeClient.open({ tokens: tokens(), cccUrl: base, iotUrl: base });
  const user = await client.getUser();
  const houses = await client.getHouses();
  await cloud.close();
  assert.equal(user.firstName, 'F');
  assert.equal(houses.length, 1);
  assert.equal(houses[0].id, 'h1');
  assert.equal(houses[0].address, 'Kazan');
  const req = cloud.seen[0];
  assert.equal(req.headers.authorization, 'Bearer ccc-1');
  assert.equal(req.headers['device-client-uid'], 'dev-1');
});

test('the live device list answers with its custom_data and online flag', async () => {
  let query = '';
  const cloud = fakeCloud({
    'GET /v6/houses/h1/devices': (s, res) => {
      query = s.query;
      json(res, 200, {
        devices: [{ id: 'd1', class: 'cam', type: 'rubetek-chinacloud-camera', natural_id: '5752186', name: 'RV-3430', online: true, custom_data: { alarm: true }, state: {} }],
      });
    },
  });
  const base = await cloud.start();
  const client = await RubetekHomeClient.open({ tokens: tokens(), cccUrl: base, iotUrl: base });
  const devices = await client.getHouseDevices('h1');
  await cloud.close();
  assert.match(query, /page=1/);
  assert.match(query, /per_page=500/);
  assert.equal(devices.length, 1);
  assert.equal(devices[0].naturalId, '5752186');
  assert.equal(devices[0].online, true);
  assert.deepEqual(devices[0].customData, { alarm: true });
});

test('the IOT device list filters the cameras as the q parameter takes it', async () => {
  const queries: string[] = [];
  const cloud = fakeCloud({
    'GET /api/personal/v1/homes/h1/devices': (s, res) => {
      queries.push(s.query);
      json(res, 200, [{ id: 'i1', natural_id: '16304', type: 'gas_sensor', parameters: { name: 'Gas' }, state: { status: 'ok', current_value: '0', units: '' } }]);
    },
  });
  const base = await cloud.start();
  const client = await RubetekHomeClient.open({ tokens: tokens(), cccUrl: base, iotUrl: base });
  const all = await client.getIotDevices('h1');
  const cams = await client.getIotDevices('h1', { cameras: true });
  await cloud.close();
  assert.match(queries[0], /q%5Bmodel_type_not_eq%5D=Cameras%3A%3ADevice/);
  assert.match(queries[1], /q%5Bmodel_type_eq%5D=Cameras%3A%3ADevice/);
  assert.equal((all[0] as IotDevice).name, 'Gas');
  assert.equal((all[0] as IotDevice).state.status, 'ok');
  assert.equal(cams.length, 1);
  const req = cloud.seen.find((s) => s.headers.authorization === 'Bearer iot-1');
  assert.ok(req, 'the IOT endpoints carry the IoT token');
});

test('the relay unlock posts the empty body the cloud wants', async () => {
  const cloud = fakeCloud({
    'POST /api/personal/v1/relays/7/unlock': (s, res) => json(res, 200, { result: 'ok', body: s.body }),
  });
  const base = await cloud.start();
  const client = await RubetekHomeClient.open({ tokens: tokens(), cccUrl: base, iotUrl: base });
  const out = await client.unlockRelay(7);
  await cloud.close();
  assert.deepEqual(out, { result: 'ok', body: '{}' });
});

test('the device patch travels as the PATCH body', async () => {
  const cloud = fakeCloud({
    'PATCH /api/personal/v1/homes/h1/devices/d9': (s, res) => json(res, 200, JSON.parse(s.body)),
  });
  const base = await cloud.start();
  const client = await RubetekHomeClient.open({ tokens: tokens(), cccUrl: base, iotUrl: base });
  const out = await client.patchDevice('h1', 'd9', { custom_data: { alarm: true } });
  await cloud.close();
  assert.deepEqual(out, { custom_data: { alarm: true } });
});

test('the WebRTC token reads its token and the 403 surfaces the cloud’s error', async () => {
  const cloud = fakeCloud({
    'GET /api/personal/v1/homes/h1/devices/d9/webrtc_token': (_s, res) => json(res, 200, { token: 'wt-1' }),
    'GET /api/personal/v1/relays/7/webrtc_token': (_s, res) => json(res, 403, { error_description: 'no_permission' }),
  });
  const base = await cloud.start();
  const client = await RubetekHomeClient.open({ tokens: tokens(), cccUrl: base, iotUrl: base });
  const token = await client.getWebrtcToken('h1', 'd9');
  await assert.rejects(client.getWebrtcToken('h1', '7', 'relays'), /no_permission/);
  await cloud.close();
  assert.equal(token, 'wt-1');
});

test('the expired token refreshes and the request goes again', async () => {
  let expired = true;
  const cloud = fakeCloud({
    'GET /v6/houses': (_s, res) => {
      if (expired) {
        expired = false;
        json(res, 401, { error: 'auth_expired' });
      } else json(res, 200, [{ id: 'h1', name: 'Home' }]);
    },
    'POST /v5/oauth/access_token': (_s, res) => json(res, 200, { access_token: 'ccc-2', refresh_token: 'ccc-r2' }),
    'POST /v5/iot/auth_token': (_s, res) => json(res, 200, { access_token: 'iot-2' }),
  });
  const base = await cloud.start();
  const store = new MemoryStore(tokens());
  const client = await RubetekHomeClient.open({ tokens: tokens(), store, cccUrl: base, iotUrl: base });
  const houses = await client.getHouses();
  await cloud.close();
  assert.equal(houses[0].id, 'h1');
  assert.equal(store.tokens?.access_token, 'ccc-2', 'the refreshed token is stored');
});

test('the watch reports the records whose state moved', async () => {
  let online = false;
  let updatedAt = '2026-12-06T00:00:00Z';
  const cloud = fakeCloud({
    'GET /v6/houses/h1/devices': (_s, res) =>
      json(res, 200, { devices: [{ id: 'd1', class: 'cam', type: 'x', natural_id: '1', online, updated_at: updatedAt, state: {} }] }),
  });
  const base = await cloud.start();
  const client = await RubetekHomeClient.open({ tokens: tokens(), cccUrl: base, iotUrl: base });
  const changes: string[] = [];
  const stop = client.watchDevices('h1', (changed) => {
    for (const c of changed) changes.push(`${c.id}:${String(c.online)}`);
  }, 20);
  await new Promise((resolve) => setTimeout(resolve, 60));
  online = true;
  updatedAt = '2026-12-06T01:00:00Z';
  await new Promise((resolve) => setTimeout(resolve, 100));
  stop();
  await cloud.close();
  assert.deepEqual(changes, ['d1:true']);
});

void runTests();