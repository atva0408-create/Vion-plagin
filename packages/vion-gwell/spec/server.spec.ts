// The cloudlinks server end to end: the client signs in through it, queries the record list, calls the panel
// and reads the panel's frames — the path-B seed proven as one stack. Run: npx tsx spec/server.spec.ts
import assert from 'node:assert/strict';

import { putU16, putU32 } from '../src/bytes.js';
import * as C from '../src/cloud.js';
import { GwellClient } from '../src/client.js';
import { gwEncodePassword } from '../src/crypto.js';
import { CALL_LIVE, liveParam } from '../src/mtp.js';
import { GwellAvSource, GwellPanel, GwellServer } from '../src/server.js';
import { flush, runTests, test } from './helpers.js';

const DEV_ID = 5752186;
const TERM_ID = 111;
const DEV_PW = '864213579';
const ACCOUNT: C.P2PAccount = {
  userId: -1500000123,
  sessionId1: 31337,
  sessionId2: 424242,
  code1: 987654,
  code2: 1357911,
  cloudUserId: '1234567890',
  cloudSessionId: 'sess-abc',
  accessId: 'acc-1',
  accessToken: 'tok',
  area: 'de',
  regRegion: 'RU',
};
const RECORDS = [
  { at: new Date(2026, 10, 17, 9, 33, 10), duration: 60 },
  { at: new Date(2026, 10, 17, 8, 46, 51), duration: 236 },
];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const fixedRand = (n: number): Uint8Array => Uint8Array.from({ length: n }, (_, i) => ((i * 13 + 7) % 251) || 1);

function putLe64(b: Uint8Array, off: number, v: number): void {
  let x = BigInt(Math.trunc(v));
  for (let i = 0; i < 8; i++) {
    b[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

/** A video access unit: the magic, the 24-byte header, one slice and the NAL in the aux. */
function videoFrame(pts: number): Uint8Array {
  const slice = Uint8Array.from([1, 2, 3]);
  const aux = Uint8Array.from([0, 0, 0, 1, 0x65, 1]);
  const out = new Uint8Array(0x1c + 2 + slice.length + aux.length);
  out.set(Uint8Array.from([0xff, 0xff, 0xff, 0x88]), 0);
  out[4] = 0;
  out[5] = 0;
  putU16(out, 6, 1);
  putU32(out, 8, aux.length);
  putLe64(out, 12, pts);
  putLe64(out, 20, pts);
  putU16(out, 0x1c, slice.length);
  out.set(slice, 0x1e);
  out.set(aux, 0x1e + slice.length);
  return out;
}

test('the server answers the client and the panel streams through it', async () => {
  const av = new GwellAvSource([videoFrame(0), videoFrame(1), videoFrame(2)]);
  const panel = new GwellPanel(DEV_ID, av);
  await panel.start();
  const server = new GwellServer({
    termId: TERM_ID,
    devId: DEV_ID,
    passwordEnc: gwEncodePassword(DEV_PW),
    panel: panel.address,
    records: RECORDS,
  });
  await server.start();

  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, {
    hosts: ['p2p.test'],
    listsrvPort: server.port,
    dns: async () => ['127.0.0.1'],
    rand: fixedRand,
  });
  await client.start();
  await flush();
  assert.ok(client.alive, 'the session is up through the server');

  // the record list travels to the server and back.
  const recs = await client.recordList(new Date(2026, 10, 17));
  assert.equal(recs.length, 2, 'both recordings come back through the server');
  assert.equal(recs[0].duration, 60);
  assert.equal(recs[1].duration, 236);

  // the call points the client at the panel, and the panel streams.
  const cp = await client.callParams();
  assert.equal(cp.calleeId, DEV_ID);
  assert.equal(cp.calleePublic.port, panel.port);
  const media = await client.call();
  await media.openStream(CALL_LIVE, liveParam());
  await sleep(80);
  assert.ok(panel.sent > 0, 'the panel streamed to the client');
  const got = await media.read(2000);
  assert.ok(got, 'a frame arrived from the panel');

  // the switch-file reaches the panel.
  const desc = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
  media.switchFile(desc, 30);
  await sleep(60);
  assert.equal(panel.switches.length, 1, 'the switch-file travelled');
  assert.deepEqual([...panel.switches[0].descriptor], [...desc]);
  assert.equal(panel.switches[0].offsetS, 30);

  // the close reaches the panel.
  await media.close();
  await sleep(60);
  assert.equal(panel.closedStreams, 1, 'the close travelled');

  await client.stop();
  panel.close();
  server.stop();
});

test('the settings write through the server', async () => {
  const server = new GwellServer({
    termId: TERM_ID,
    devId: DEV_ID,
    passwordEnc: gwEncodePassword(DEV_PW),
    panel: { address: '127.0.0.1', port: 1 },
    records: RECORDS,
  });
  await server.start();
  const client = new GwellClient(ACCOUNT, DEV_ID, DEV_PW, {
    hosts: ['p2p.test'],
    listsrvPort: server.port,
    dns: async () => ['127.0.0.1'],
    rand: fixedRand,
  });
  await client.start();
  await flush();
  const reply = await client.setVolume(5);
  assert.equal(reply.result, 1, 'the server acked the setting');
  assert.equal(reply.entries[0]?.type, 14, 'the volume setting echoed back');
  assert.equal(reply.entries[0]?.value, 5);
  await client.stop();
  server.stop();
});

void runTests();