// The KCP ARQ — the round trip, the ordering, the acks and the retransmission of a lost segment.
// Run: npx tsx spec/kcp.spec.ts
import assert from 'node:assert/strict';

import { CMD_ACK, CMD_PUSH, Kcp, MSS, MTU, OVERHEAD, WND, encodeSegment, firstConv, iterSegments } from '../src/kcp.js';
import { runTests, test } from './helpers.js';

interface Pair {
  a: Kcp;
  b: Kcp;
  step: () => void;
  lose: (n: number) => void;
}

/** Two KCP ends over a datagram pair with an optional lossy a→b direction and a driven clock. */
function makePair(conv = 7, lossy = false): Pair {
  const a2b: Uint8Array[] = [];
  const b2a: Uint8Array[] = [];
  const a = new Kcp(conv, (d) => a2b.push(d));
  const b = new Kcp(conv, (d) => b2a.push(d));
  let now = 1000;
  let loseCount = 0;
  const step = (): void => {
    now += 20;
    a.update(now);
    b.update(now);
    for (const d of a2b.splice(0)) {
      if (lossy && loseCount > 0) {
        loseCount--;
        continue;
      }
      b.input(d);
    }
    for (const d of b2a.splice(0)) a.input(d);
  };
  return { a, b, step, lose: (n: number) => (loseCount = n) };
}

test('the header round-trips and a conv reads from it', () => {
  const seg = {
    conv: 0x77,
    cmd: CMD_PUSH,
    frg: 0,
    wnd: 32,
    ts: 123456,
    sn: 9,
    una: 3,
    data: Uint8Array.from([1, 2, 3, 4]),
  };
  const encoded = encodeSegment(seg);
  assert.equal(encoded.length, OVERHEAD + 4);
  assert.equal(firstConv(encoded), 0x77);
  const [decoded] = [...iterSegments(encoded)];
  assert.deepEqual(decoded, seg);
  assert.equal(firstConv(new Uint8Array(4)), null);
});

test('a message travels and comes back whole', () => {
  const { a, b, step } = makePair();
  const small = Uint8Array.from([1, 2, 3]);
  const big = Uint8Array.from(Array.from({ length: MSS }, (_, i) => i & 0xff));
  a.send(small);
  a.send(big);
  for (let i = 0; i < 8; i++) step();
  const got1 = b.recv();
  const got2 = b.recv();
  assert.ok(got1 && got2);
  assert.deepEqual(got1, small);
  assert.deepEqual(got2, big);
  assert.equal(b.pendingMessages(), 0);
});

test('thirty messages arrive in order', () => {
  const { a, b, step } = makePair(9);
  for (let i = 0; i < 30; i++) {
    const msg = new Uint8Array(64);
    msg[0] = i & 0xff;
    msg[1] = (i >> 8) & 0xff;
    a.send(msg);
  }
  for (let i = 0; i < 40; i++) step();
  for (let i = 0; i < 30; i++) {
    const msg = b.recv();
    assert.ok(msg, `message ${i} arrived`);
    assert.equal(msg[0] | (msg[1] << 8), i);
  }
  assert.equal(a.duplicates, 0);
  assert.equal(a.dead, false);
});

test('a lost segment comes back on the retransmission timer', () => {
  const { a, b, step, lose } = makePair(11, true);
  const msg = Uint8Array.from([7, 7, 7, 7, 7]);
  a.send(msg);
  a.update(1020); // the first transmission — it is lost
  lose(1);
  assert.equal(b.recv(), null);
  for (let i = 0; i < 40; i++) step(); // the retransmission timer fires (RTO starts at 200 ms)
  const got = b.recv();
  assert.ok(got, 'the segment came back');
  assert.deepEqual(got, msg);
});

test('an oversized message is refused', () => {
  const { a } = makePair();
  assert.throws(() => a.send(new Uint8Array(MSS + 1)), /larger than one KCP segment/);
  assert.equal(WND, 64);
  assert.equal(MTU - OVERHEAD, MSS);
  assert.equal(CMD_ACK, 82);
});

void runTests();