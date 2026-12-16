// The relay frames, the pings and the call parameters — byte for byte against the vectors the Python relay.py
// produces (spec/cloud-vectors.json). Run: npx tsx spec/relay.spec.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { hex, unhex } from '../src/bytes.js';
import {
  PING, PING_LEN, PONG, buildPing, buildRelayFrame, checkOk, checkValue, controlConv, frameLength, frameType,
  isForwarded, isPing, mediaConv, parseCallParams, parsePing, parseRelayFrame, pongFor, splitStream,
} from '../src/relay.js';
import { runTests, test } from './helpers.js';

const vectors = JSON.parse(readFileSync(new URL('./cloud-vectors.json', import.meta.url), 'utf8')) as {
  relay: { frame: string; ftype: number; dest: number | null; payload: string; ok: boolean }[];
  split: { whole: string[]; rest_len: number };
  pings: { wire: string; len: number; parsed: (number | null)[]; pong: (number | null)[] }[];
  call: {
    body: string; link: number; caller: number; callee: number;
    callerPublic: [number, string]; calleePublic: [number, string];
    relays: [number, number, string][]; mediaConv: number; controlConv: number;
  };
};

test('relay frames: built, checked and parsed back to their type, dest and payload', () => {
  for (const v of vectors.relay) {
    const f = unhex(v.frame);
    assert.equal(frameType(f), v.ftype);
    assert.equal(frameLength(f), f.length);
    assert.equal(isForwarded(f), v.dest !== null);
    assert.equal(checkValue(f), (f[2] | (f[3] << 8)) >>> 0, 'the check word is the one carried');
    assert.equal(checkOk(f), v.ok);
    const p = parseRelayFrame(f);
    assert.equal(p.ftype, v.ftype);
    assert.equal(p.destId, v.dest);
    assert.equal(hex(p.payload), v.payload);
    assert.equal(p.checkOk, v.ok);
    const rebuilt = buildRelayFrame(v.ftype, p.payload, v.dest);
    assert.equal(hex(rebuilt), v.frame, 'rebuilt byte for byte');
  }
});

const concat = (...arrs: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(arrs.reduce((sum, a) => sum + a.length, 0));
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
};

test('splitStream: the whole frames separate, the arriving one stays whole in the rest', () => {
  const buf = concat(...vectors.split.whole.map(unhex));
  const { frames, rest } = splitStream(buf);
  assert.deepEqual(frames.map(hex), vectors.split.whole);
  assert.equal(rest.length, 0);
  const withTail = concat(...vectors.split.whole.map(unhex), Uint8Array.from([0x88, 0x02, 1, 2]));
  const second = splitStream(withTail);
  assert.equal(second.frames.length, vectors.split.whole.length);
  assert.equal(second.rest.length, 4);
});

test('pings: built at the protocol length, parsed back, and pongFor answers them', () => {
  for (const v of vectors.pings) {
    const wire = unhex(v.wire);
    assert.equal(wire.length, v.len);
    assert.equal(wire.length, PING_LEN);
    const p = parsePing(wire);
    assert.ok(p);
    assert.deepEqual([p.sub, p.linkId, p.srcId, p.dstId, p.counter, p.clockMs, p.directFlag, p.probeSize,
      p.rtt, p.sideTag, p.startClock, p.tail], v.parsed);
    assert.equal(isPing(p), v.parsed[0] === PING);
    // the generator's pongFor drew its own src id and picked `relayed` per case, so both come back in
    const pong = pongFor(p, 4242, v.pong[4] === PING_LEN);
    assert.deepEqual([pong.sub, pong.linkId, pong.dstId, pong.probeSize], [v.pong[0], v.pong[1], v.pong[3], v.pong[4]]);
    assert.equal(pong.srcId, 4242);
    assert.equal(pong.sub, PONG);
    assert.equal(hex(buildPing(pong)).length, PING_LEN * 2);
  }
});

test('call parameters: the two ends and the relay table come out of the crafted body', () => {
  const cp = parseCallParams(unhex(vectors.call.body));
  assert.equal(cp.linkId, vectors.call.link);
  assert.equal(cp.callerId, vectors.call.caller);
  assert.equal(cp.calleeId, vectors.call.callee);
  assert.deepEqual([cp.callerPublic.port, cp.callerPublic.host], vectors.call.callerPublic);
  assert.deepEqual([cp.calleePublic.port, cp.calleePublic.host], vectors.call.calleePublic);
  assert.deepEqual(cp.relays.map((r) => [r.serverId, r.endpoint.port, r.endpoint.host]), vectors.call.relays);
  assert.equal(mediaConv(cp), vectors.call.mediaConv);
  assert.equal(controlConv(cp), vectors.call.controlConv);
});

void runTests();
