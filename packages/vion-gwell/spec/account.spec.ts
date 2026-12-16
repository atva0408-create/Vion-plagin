// The cloud sign-in: the hashes, the anonymous access key, the signatures, the login and device-list requests,
// and the parsed login answer — using offline vectors with synthetic application credentials.
// Run: npx tsx spec/account.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { hex } from '../src/bytes.js';
import {
  appKeysFromEnvironment, APP_VERSION, LOGIN_HOST, anonymousSecureKey, buildDeviceListRequest, buildLoginRequest,
  javaStringHash, parseLoginResponse, passwordHash, phoneUuid, signature, tostr32Digit, tokenSignature,
  tokenSigningKey, versionCode,
} from '../src/account.js';
import { termId, legacyUserId, type P2PAccount } from '../src/cloud.js';
import { runTests, test } from './helpers.js';

const vectors = JSON.parse(readFileSync(new URL('./cloud-vectors.json', import.meta.url), 'utf8')) as {
  hashes: { pwd: string; jsh: number; uuid: string; ver: number };
  anon: { id: string; secret: string; digits: string };
  sig: string;
  tokSig: { key: string; sig: string };
  login: { headers: Record<string, string>; body: string };
  devList: { headers: Record<string, string>; body: string };
  parsed: {
    userId: number; sessionId1: number; sessionId2: number; code1: number; code2: number;
    cloudUserId: string | null; cloudSessionId: string | null; accessId: string | null;
    accessToken: string | null; area: string | null; regRegion: string | null;
    termId: number; legacy: string | null;
  };
  account: P2PAccount;
};

const APP_KEYS = appKeysFromEnvironment({
  VION_GWELL_APP_ID: 'a'.repeat(32),
  VION_GWELL_IOT_APP_ID: 'b'.repeat(32),
  VION_GWELL_APP_TOKEN: 'c'.repeat(64),
});

test('missing credentials fail before sending any request', () => {
  assert.throws(() => appKeysFromEnvironment({}), /not been configured/);
  assert.throws(() => appKeysFromEnvironment({ VION_GWELL_APP_ID: 'test', VION_GWELL_IOT_APP_ID: 'test', VION_GWELL_APP_TOKEN: '  ' }), /not been configured/);
});

const TOKEN = 'ab'.repeat(64) + 'cd'.repeat(64);
const SEED = 'homeassistant-yoosee_cloud-owner@example.com';
const PAIRS: Record<string, string> = {
  host: LOGIN_HOST,
  'x-iotvideo-accessid': vectors.anon.id,
  'x-iotvideo-nonce': '555',
  'x-iotvideo-timestamp': '1733333334',
  'x-iotvideo-appid': APP_KEYS.iotVideoAppId,
  'x-iotvideo-appver': APP_VERSION,
  payload: 'deadbeef',
};

test('the hashes: the md5 of the password, the java string hash, the installation uuid, the version code', () => {
  assert.equal(passwordHash('Sample-Pass-7'), vectors.hashes.pwd);
  assert.equal(javaStringHash(SEED), vectors.hashes.jsh);
  assert.equal(phoneUuid(SEED), vectors.hashes.uuid);
  assert.equal(versionCode('1.2.3.4'), vectors.hashes.ver);
});

test('the anonymous key pair of a moment: the access id and the secret the login signs with', () => {
  const [id, secret] = anonymousSecureKey(APP_KEYS.iotVideoAppId + APP_VERSION, 1733333333, 17);
  assert.equal(id, vectors.anon.id);
  assert.equal(secret, vectors.anon.secret);
  assert.equal(tostr32Digit(BigInt(id)), vectors.anon.digits);
});

test('the signatures: the sorted-pairs HMAC over the secret and over the token key', () => {
  assert.equal(signature(PAIRS, vectors.anon.secret), vectors.sig);
  assert.equal(hex(tokenSigningKey(TOKEN)), vectors.tokSig.key);
  assert.equal(tokenSignature(PAIRS, TOKEN), vectors.tokSig.sig);
});

test('the login request: every header and the body, byte for byte', () => {
  const req = buildLoginRequest(APP_KEYS, 'owner@example.com', 'Sample-Pass-7', {
    uniqueId: 'uid-1',
    loginRegion: 'RU',
    language: 'en',
    region: 'RU',
    area: 'de',
    nowMs: 1733333333999,
    nonce: 424242,
    rnd: 17,
  });
  assert.deepEqual(req.headers, vectors.login.headers);
  assert.equal(Buffer.from(req.body).toString('utf8'), vectors.login.body);
});

test('the device-list request of the logged-in account', () => {
  // the very account the generator parsed from the login answer, token included — the signature covers it
  const acc = parseLoginResponse({
    data: {
      userId: '-1500000123', sessionId: 31337, sessionId2: 424242, vcode1: 987654, vcode2: 1357911,
      accessId: 'acc-1', accessToken: TOKEN, area: 'de', regRegion: 'RU',
    },
  });
  const req = buildDeviceListRequest(APP_KEYS, acc, {
    uniqueId: 'uid-1',
    region: 'RU',
    language: 'en',
    lastDeviceId: 0,
    nowMs: 1733333334000,
    nonce: 777,
  });
  assert.deepEqual(req.headers, vectors.devList.headers);
  assert.equal(Buffer.from(req.body).toString('utf8'), vectors.devList.body);
});

test('the parsed login answer is the account the P2P session runs on', () => {
  const acc = parseLoginResponse({
    data: {
      userId: '-1500000123', sessionId: 31337, sessionId2: 424242, vcode1: 987654, vcode2: 1357911,
      accessId: 'acc-1', accessToken: TOKEN, area: 'de', regRegion: 'RU',
    },
  });
  const p = vectors.parsed;
  assert.equal(acc.userId, p.userId);
  assert.equal(acc.sessionId1, p.sessionId1);
  assert.equal(acc.sessionId2, p.sessionId2);
  assert.equal(acc.code1, p.code1);
  assert.equal(acc.code2, p.code2);
  assert.equal(acc.cloudUserId, p.cloudUserId);
  assert.equal(acc.cloudSessionId, p.cloudSessionId);
  assert.equal(acc.accessId, p.accessId);
  assert.equal(acc.accessToken, p.accessToken);
  assert.equal(acc.area, p.area);
  assert.equal(acc.regRegion, p.regRegion);
  assert.equal(termId(acc), p.termId);
  assert.equal(legacyUserId(acc), p.legacy);
});

void runTests();
