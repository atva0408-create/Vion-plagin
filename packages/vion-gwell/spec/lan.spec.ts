// The panel's LAN port: the password block against the Python DES, the settings and device-info reads on the
// wire, and the acks coming back. Run: npx tsx spec/lan.spec.ts
import assert from 'node:assert/strict';
import { createSocket, type RemoteInfo } from 'node:dgram';

import { hex, putU32, u32 } from '../src/bytes.js';
import { desBlock, desKeys } from '../src/crypto.js';
import { LanPanel } from '../src/lan.js';
import { runTests, test } from './helpers.js';

const DES_KEY = Uint8Array.from(Buffer.from('8c270a3eb9ec4d0e', 'hex'));

function block(password: number, nonce: number): string {
  const plain = new Uint8Array(8);
  putU32(plain, 0, password);
  putU32(plain, 4, nonce);
  return hex(desBlock(plain, desKeys(DES_KEY), true));
}

test('the password block of the protocol: DES-decrypting the password and the nonce with the known key', () => {
  assert.equal(block(864213579, 0), '642747e98c49cef3');
  assert.equal(block(864213579, 0xdeadbeef), '0850b8a9410f4d5f');
});

test('the settings read reaches the panel and its ack comes back to the caller', async () => {
  const fake = createSocket('udp4');
  const seen: Uint8Array[] = [];
  fake.on('message', (msg: Buffer, rinfo: RemoteInfo) => {
    const req = Uint8Array.from(msg);
    seen.push(req);
    // the sixteen-byte ack of the RV-3430: 0x61, the kind, the two ends, the echoed msgid, and the zeros
    const ack = new Uint8Array(16);
    ack[0] = 0x61;
    ack[1] = 0x02;
    ack[2] = 0x01;
    ack[3] = req[2];
    ack.set(req.subarray(4, 8), 4);
    fake.send(ack, rinfo.port, rinfo.address);
  });
  await new Promise<void>((res) => fake.bind(0, '127.0.0.1', res));
  const port = (fake.address() as { port: number }).port;

  const panel = new LanPanel('127.0.0.1', '864213579', { port, timeoutMs: 1500 });
  await panel.start();
  const ack = await panel.ping();
  assert.ok(ack, 'the panel answered');
  assert.equal(ack?.[0], 0x61);
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 0x60, 'the request carries the protocol byte');
  assert.equal(seen[0][1], 0x03, 'the settings read');
  assert.equal(seen[0].length, 12 + 8 + 4, 'the header, the password block and the zeros');
  assert.equal(u32(seen[0], 8), 12, 'the length word counts the payload');

  const info = await panel.deviceInfo();
  assert.ok(info, 'the device info answered too');
  assert.equal(seen[1].length, 12 + 8 + 36, 'the 0x27 tag with the 35 zero bytes behind it');
  assert.equal(seen[1][20], 0x27, 'the tag sits after the password block');

  await panel.close();
  fake.close();
});

test('a panel that stays quiet answers with null, not with a hang', async () => {
  const quiet = createSocket('udp4');
  await new Promise<void>((res) => quiet.bind(0, '127.0.0.1', res));
  const panel = new LanPanel('127.0.0.1', '864213579', {
    port: (quiet.address() as { port: number }).port,
    timeoutMs: 300,
  });
  await panel.start();
  assert.equal(await panel.ping(), null);
  await panel.close();
  quiet.close();
});

void runTests();
