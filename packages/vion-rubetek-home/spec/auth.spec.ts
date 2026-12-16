// The sign-in and the refresh against a fake cloud. Run: npx tsx spec/auth.spec.ts
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileStore, MemoryStore, RubetekAuth, generateDeviceId, rubetekHeaders } from '../src/auth.js';
import { sendJson } from '../src/http.js';
import { fakeCloud, json } from './fake.js';
import { runTests, test } from './helpers.js';

test('the device id is 16 characters of the app charset', () => {
  const id = generateDeviceId();
  assert.match(id, /^[A-Za-z0-9]{16}$/);
  assert.notEqual(id, generateDeviceId());
});

test('the headers are the app’s own and the extras win', () => {
  const h = rubetekHeaders('dev-1', { Authorization: 'Bearer x' });
  assert.equal(h['Device-Client-UID'], 'dev-1');
  assert.equal(h['Device-Client-App'], 'Rubetek');
  assert.equal(h['Accept-Language'], 'ru');
  assert.equal(h['User-Agent'], 'Ruband/vion (VION; Linux; id: dev-1)');
  assert.equal(h.Authorization, 'Bearer x');
});

test('no code is sent when the application secret is missing', async () => {
  const auth = new RubetekAuth({ device_id: 'dev-1' }, { iotUrl: 'http://127.0.0.1:1/' });
  await assert.rejects(() => auth.verifyCode('1234', { email: 'owner@example.test' }), /secret is required/);
});

test('the code becomes the IoT token and the IoT token becomes the CCC pair', async () => {
  const cloud = fakeCloud({
    'POST /api/v1/code_requests': (_s, res) => json(res, 200, {}),
    'POST /oauth/token': (_s, res) => json(res, 200, { access_token: 'iot-1', refresh_token: 'iot-r1', token_type: 'Bearer' }),
    'POST /v5/oauth/iot': (_s, res) => json(res, 200, { access_token: 'ccc-1', refresh_token: 'ccc-r1' }),
  });
  const base = await cloud.start();
  const store = new MemoryStore({ device_id: 'dev-1' });
  const auth = new RubetekAuth({ device_id: 'dev-1' }, { cccUrl: base, iotUrl: base, store, clientSecret: 'fake' });
  await auth.requestCode({ phone: '+79001234567' });
  const tokens = await auth.verifyCode('1234', { phone: '+79001234567' });
  await cloud.close();

  assert.equal(tokens.iot_access_token, 'iot-1');
  assert.equal(tokens.access_token, 'ccc-1');
  assert.equal(tokens.refresh_token, 'ccc-r1');
  assert.equal(store.tokens, tokens, 'the store keeps the new tokens');
  const code = cloud.seen.find((s) => s.path === '/api/v1/code_requests');
  assert.ok(code);
  assert.deepEqual(JSON.parse(code.body), { code_request: { length: 4, method: 'flash_call', phone: '+79001234567' } });
  assert.equal(code.headers['device-client-uid'], 'dev-1');
  const oauth = cloud.seen.find((s) => s.path === '/oauth/token');
  assert.ok(oauth);
  assert.match(oauth.query, /grant_type=password/);
  assert.match(oauth.query, /client_secret=fake/);
  assert.match(oauth.query, /code=1234/);
  assert.match(oauth.query, /phone=%2B79001234567/);
  assert.equal(oauth.headers['user-agent'], 'okhttp/4.12.0');
  const iot = cloud.seen.find((s) => s.path === '/v5/oauth/iot');
  assert.ok(iot);
  assert.deepEqual(JSON.parse(iot.body), { client_id: 'rubetek_android', token: 'Bearer iot-1' });
});

test('the refresh swaps the CCC access token and re-issues the IoT token', async () => {
  const cloud = fakeCloud({
    'POST /v5/oauth/access_token': (_s, res) => json(res, 200, { access_token: 'ccc-2', refresh_token: 'ccc-r2' }),
    'POST /v5/iot/auth_token': (s, res) => json(res, 200, { access_token: s.headers.authorization === 'Bearer ccc-2' ? 'iot-2' : 'iot-bad' }),
  });
  const base = await cloud.start();
  const store = new MemoryStore({ device_id: 'dev-1', refresh_token: 'ccc-r1' });
  const auth = new RubetekAuth({ device_id: 'dev-1', refresh_token: 'ccc-r1' }, { cccUrl: base, iotUrl: base, store });
  const tokens = await auth.refresh();
  await cloud.close();

  assert.equal(tokens.access_token, 'ccc-2');
  assert.equal(tokens.refresh_token, 'ccc-r2');
  assert.equal(tokens.iot_access_token, 'iot-2');
  assert.equal(store.tokens, tokens);
  const iot = cloud.seen.find((s) => s.path === '/v5/iot/auth_token');
  assert.equal(iot?.headers.authorization, 'Bearer ccc-2');
});

test('the refresh without a refresh token asks for the sign-in', async () => {
  const auth = new RubetekAuth({ device_id: 'dev-1' });
  await assert.rejects(auth.refresh(), /no refresh token/);
});

test('the 401 runs the refresh and the request goes again', async () => {
  let hits = 0;
  const cloud = fakeCloud({
    'GET /probe': (_s, res) => {
      hits += 1;
      if (hits === 1) json(res, 401, { error: 'auth_expired' });
      else json(res, 200, { ok: 1 });
    },
  });
  const base = await cloud.start();
  let refreshed = 0;
  const out = await sendJson({ onUnauthorized: async () => { refreshed += 1; } }, `${base}probe`, {});
  await cloud.close();
  assert.deepEqual(out, { ok: 1 });
  assert.equal(refreshed, 1);
  assert.equal(hits, 2);
});

test('the 429 waits the backoff and the request goes again', async () => {
  let hits = 0;
  const cloud = fakeCloud({
    'GET /slow': (_s, res) => {
      hits += 1;
      if (hits === 1) {
        res.statusCode = 429;
        res.end('{}');
      } else json(res, 200, { ok: 2 });
    },
  });
  const base = await cloud.start();
  const out = await sendJson({ retryTimeoutMs: 5 }, `${base}slow`, {});
  await cloud.close();
  assert.deepEqual(out, { ok: 2 });
  assert.equal(hits, 2);
});

test('the file store round-trips the tokens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rubetek-home-'));
  const path = join(dir, 'tokens.json');
  const store = new FileStore(path);
  const tokens = { device_id: 'dev-1', access_token: 'ccc-1', refresh_token: 'ccc-r1' };
  await store.save(tokens);
  const loaded = await store.load();
  await rm(dir, { recursive: true, force: true });
  assert.deepEqual(loaded, tokens);
});

void runTests();