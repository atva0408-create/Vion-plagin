// The P2P cloud layer: the account's words, the material hash, every frame builder and parser, and the session
// codec — byte for byte against the vectors the Python cloud.py produces (spec/cloud-vectors.json). The rebuilds
// below call the builders in the generator's own order, so the id counter and the randomness line up.
// Run: npx tsx spec/cloud.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { hex, unhex } from '../src/bytes.js';
import {
  PROC_ACK, ST_CALLING, ST_DETECT, ST_MESG,
  GuteCodec, buildCalling, buildCertify, buildDetect, buildHeartbeat, buildInitInfo,
  buildListsrf, buildQueryFriends, buildRemoteMsg, codeBytes, legacyUserId, materialHash,
  parseCertifyResp, parseDetectReply, parseListsrfReply, parseQueryFriendsResp, parseRemoteMsg,
  sessionBytes, termId,
  type P2PAccount, type Rand,
} from '../src/cloud.js';
import { MODE_SESSION } from '../src/gute.js';
import { runTests, test } from './helpers.js';

const vectors = JSON.parse(readFileSync(new URL('./cloud-vectors.json', import.meta.url), 'utf8')) as {
  account: P2PAccount;
  acct: { termId: number; code: string; session: string; legacy: string | null };
  matHash: { data: string; hash: number }[];
  built: Record<string, [number, string]>;
  listsrvReply: { body: string; servers: [string, number][] };
  detectReply: { wire: string; tick: number };
  certifyResp: { frame: string; result: number; token: number; bits: number; modulus: string };
  queryFriendsResp: { frame: string; friends: [number, boolean][] };
  remoteMsg: { frame: string; dest: number; src: number; w20: number; w22: number; msgId: number; payload: string };
  sessionRoundtrip: { fid: number; wire: string; subtype: number; body: string; termId: number; frameId: number };
  ackOf: { ack: string; needsAck: boolean; responseTo: number | null };
};

const fixedRand: Rand = (n) => Uint8Array.from({ length: n }, (_, i) => ((i * 13 + 7) % 251) || 1);

test('the account: the term id and the code and session words of the frames', () => {
  const a = vectors.account;
  assert.equal(termId(a), vectors.acct.termId);
  assert.equal(hex(codeBytes(a)), vectors.acct.code);
  assert.equal(hex(sessionBytes(a)), vectors.acct.session);
  assert.equal(legacyUserId(a), vectors.acct.legacy);
});

test('the material hash: every vector lands on the number the Python fold produces', () => {
  for (const v of vectors.matHash) assert.equal(materialHash(unhex(v.data)), v.hash, v.data);
});

test('every frame the client builds comes out byte for byte as the Python builds it', () => {
  const codec = new GuteCodec(vectors.account, fixedRand);
  // the listsrv frame carries the fixed id and comes back as the wire alone, as the protocol builds it
  assert.equal(vectors.built.listsrf[0], 0);
  assert.equal(hex(buildListsrf(codec)), vectors.built.listsrf[1]);
  const built: [number, Uint8Array][] = [
    buildDetect(codec, 1733333333123),
    buildCertify(codec),
    buildHeartbeat(codec, Uint8Array.from([0xab, 0xcd])),
    buildInitInfo(codec),
    buildQueryFriends(codec, [7000123, 42]),
    buildCalling(codec, 0x11223344, 7000123, 123456),
    buildRemoteMsg(codec, 7000123, 77, 864213579, unhex('030100000a0b0c')),
  ];
  const names = ['detect', 'certify', 'heartbeat', 'initInfo', 'queryFriends', 'calling', 'remoteMsg'];
  names.forEach((name, i) => {
    assert.deepEqual([built[i][0], hex(built[i][1])], vectors.built[name], name);
  });
  assert.equal(built[0][1][1], ST_DETECT, 'the first is the detect');
  assert.equal(built[5][1][1], ST_CALLING, 'the calling frame');
  assert.equal(built[6][1][1], ST_MESG, 'the device-message frame');
});

test('the listsrv reply parses into its endpoints', () => {
  const servers = parseListsrfReply(unhex(vectors.listsrvReply.body));
  assert.deepEqual(servers.map((s) => [s.host, s.port]), vectors.listsrvReply.servers);
});

test('the detect reply carries the server tick', () => {
  assert.equal(parseDetectReply(unhex(vectors.detectReply.wire)), vectors.detectReply.tick);
  assert.equal(parseDetectReply(new Uint8Array(32)), null, 'a frame that is not the detect answer');
});

test('the certify answer gives the token, the key size and the RSA modulus', () => {
  const codec = new GuteCodec(vectors.account, fixedRand);
  const resp = parseCertifyResp(codec.decode(unhex(vectors.certifyResp.frame)));
  assert.equal(resp.result, vectors.certifyResp.result);
  assert.equal(resp.token, vectors.certifyResp.token);
  assert.equal(resp.bits, vectors.certifyResp.bits);
  assert.equal(hex(resp.modulus), vectors.certifyResp.modulus);
});

test('the friend query answer marks the devices online', () => {
  const codec = new GuteCodec(vectors.account, fixedRand);
  const friends = parseQueryFriendsResp(codec.decode(unhex(vectors.queryFriendsResp.frame)));
  assert.deepEqual(friends.map((f) => [f.devId, f.online]), vectors.queryFriendsResp.friends);
});

test('a device message parses into its words and payload', () => {
  const codec = new GuteCodec(vectors.account, fixedRand);
  const m = parseRemoteMsg(codec.decode(unhex(vectors.remoteMsg.frame)));
  assert.deepEqual(
    [m.destId, m.srcId, m.w20, m.w22, m.msgId, hex(m.payload)],
    [vectors.remoteMsg.dest, vectors.remoteMsg.src, vectors.remoteMsg.w20, vectors.remoteMsg.w22,
      vectors.remoteMsg.msgId, vectors.remoteMsg.payload],
  );
});

test('the session codec: mode 2 encrypts with the session key and decodes back', () => {
  const sc = new GuteCodec(vectors.account, fixedRand);
  sc.setSessionKey(Uint8Array.from(Array.from({ length: 32 }, (_, i) => i)));
  assert.equal(sc.mode, MODE_SESSION);
  const [fid, wire] = sc.build(ST_MESG, Uint8Array.from(Buffer.from('hello-press')), { proc: PROC_ACK, flags: 1 });
  assert.equal(fid, vectors.sessionRoundtrip.fid);
  assert.equal(hex(wire), vectors.sessionRoundtrip.wire);
  const dec = sc.decode(wire);
  assert.equal(dec.subtype, vectors.sessionRoundtrip.subtype);
  assert.equal(hex(dec.body), vectors.sessionRoundtrip.body);
  assert.equal(dec.termId, vectors.sessionRoundtrip.termId);
  assert.equal(dec.frameId, vectors.sessionRoundtrip.frameId);
  assert.equal(hex(sc.ack(dec, 0)), vectors.ackOf.ack);
  assert.equal(sc.needsAck(dec), vectors.ackOf.needsAck);
  assert.equal(sc.responseTo(dec), vectors.ackOf.responseTo);
});

void runTests();
