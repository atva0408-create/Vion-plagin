// The Gwell source on a fake client: a calling frame rings and is announced, a device message rings on its
// command, and the mesgCmds filter keeps only the commands that ring. Run: npx tsx spec/gwell.spec.ts
import assert from 'node:assert/strict';

import type { P2PAccount } from '@vionvision/gwell';

import { GwellRingSource } from '../src/gwell.js';
import type { GwellLike, GwellListener } from '../src/types.js';
import { runTests, test } from './helpers.js';

const ACCOUNT: P2PAccount = {
  userId: 42, sessionId1: 1, sessionId2: 2, code1: 3, code2: 4,
  cloudUserId: '42', cloudSessionId: '1', accessId: 'a', accessToken: 't', area: 'ru', regRegion: 'RU',
};

class FakeClient implements GwellLike {
  alive = false;
  stopped = false;
  constructor(readonly devId: number, readonly listener: GwellListener) {}
  async start(): Promise<void> {
    this.alive = true;
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.alive = false;
  }
}

test('a calling frame rings and is announced; a device message rings on its command', async () => {
  const rings: string[] = [];
  const calling: number[] = [];
  const online: boolean[] = [];
  let client: FakeClient | null = null;
  const source = new GwellRingSource(
    {
      account: ACCOUNT,
      devId: 5752186,
      devPassword: 'pw',
      clientFactory: (_a, d, _p, l) => {
        client = new FakeClient(d, l);
        return client;
      },
    },
    (info) => rings.push(info ?? ''),
    (devId) => calling.push(devId),
    (ok) => online.push(ok),
  );
  await source.start();
  assert.ok(client, 'the client was built');
  assert.deepEqual(online, [true], 'the session is up');
  client!.listener.calling(5752186);
  assert.deepEqual(calling, [5752186], 'the owner hears the panel calling');
  assert.deepEqual(rings, ['calling 5752186'], 'the calling frame rings');
  client!.listener.mesg(5752186, Uint8Array.from([0x86, 1, 2]));
  assert.deepEqual(rings, ['calling 5752186', 'mesg 0x86'], 'the device message rings with its command');
  client!.listener.mesg(5752186, new Uint8Array(0));
  assert.equal(rings.length, 2, 'an empty message does not ring');
  await source.stop();
  assert.ok(client!.stopped, 'the client stopped with the source');
});

test('the mesgCmds filter keeps only the commands that ring', async () => {
  const rings: string[] = [];
  let client: FakeClient | null = null;
  const source = new GwellRingSource(
    {
      account: ACCOUNT,
      devId: 5752186,
      devPassword: 'pw',
      mesgCmds: [0x86],
      clientFactory: (_a, d, _p, l) => {
        client = new FakeClient(d, l);
        return client;
      },
    },
    (info) => rings.push(info ?? ''),
    () => undefined,
    () => undefined,
  );
  await source.start();
  client!.listener.mesg(5752186, Uint8Array.from([0x11, 0]));
  assert.deepEqual(rings, [], 'the filtered command stays quiet');
  client!.listener.mesg(5752186, Uint8Array.from([0x86, 0]));
  assert.deepEqual(rings, ['mesg 0x86'], 'the wanted command rings');
  await source.stop();
});

void runTests();
