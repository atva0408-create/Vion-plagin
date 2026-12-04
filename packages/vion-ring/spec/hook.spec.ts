// The hook source: POST /ring rings the watcher — with the token checked, the body passed along, and the port
// free again after the stop. Run: npx tsx spec/hook.spec.ts
import assert from 'node:assert/strict';
import { get as httpGet } from 'node:http';

import { HookSource } from '../src/hook.js';
import { runTests, test } from './helpers.js';

const PORT = 34567;

test('POST /ring rings with the token checked and the body passed along', async () => {
  const rings: (string | undefined)[] = [];
  const source = new HookSource({ port: PORT, token: 'sekret' }, (info) => rings.push(info));
  await source.start();
  try {
    const noToken = await fetch(`http://127.0.0.1:${PORT}/ring`, { method: 'POST' });
    assert.equal(noToken.status, 403, 'the token is required');
    const withToken = await fetch(`http://127.0.0.1:${PORT}/ring?token=sekret`, {
      method: 'POST',
      body: 'keyup at the door',
    });
    assert.equal(withToken.status, 200);
    assert.equal(await withToken.text(), 'ok');
    const empty = await fetch(`http://127.0.0.1:${PORT}/ring?token=sekret`, { method: 'POST' });
    assert.equal(empty.status, 200);
    const get = await fetch(`http://127.0.0.1:${PORT}/`);
    assert.equal(get.status, 200);
    assert.equal(await get.text(), 'ring');
    const wrong = await fetch(`http://127.0.0.1:${PORT}/else`, { method: 'POST' });
    assert.equal(wrong.status, 200, 'anything else is the index');
  } finally {
    await source.stop();
  }
  assert.deepEqual(rings, ['keyup at the door', undefined], 'the body rings, the empty one rings bare');
});

test('the port is free again after the stop', async () => {
  const first = new HookSource({ port: PORT }, () => undefined);
  await first.start();
  await first.stop();
  const second = new HookSource({ port: PORT }, () => undefined);
  await second.start();
  // http.get, not fetch: the pooled connection of the first server would still be in undici's memory
  const status = await new Promise<number>((resolve, reject) => {
    httpGet(`http://127.0.0.1:${PORT}/`, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    }).on('error', reject);
  });
  assert.equal(status, 200);
  await second.stop();
});

void runTests();