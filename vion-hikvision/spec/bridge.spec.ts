// The plugin's side of the conversation with the real helper of this platform: no account, no device.
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Bridge } from '../../packages/camera-link/bridge.js';

const helper = fileURLToPath(new URL('../binary/' + process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
if (process.platform !== 'win32') chmodSync(helper, 0o700);

const lan = { brand: 'Hikvision', mode: 'lan', target: '192.168.255.254', username: 'viewer', password: 'fake', port: 1 } as const;
let closed = 0;
const open = (connection: object = {}) => new Bridge({ ...lan, ...connection } as never, () => closed++, helper);

const bridge = open();
const first = await bridge.stream(1, false);
assert.notEqual(first, await bridge.stream(1, false));
await bridge.revoke(1);
await assert.rejects(bridge.stream(0, false), /Check the address/);
bridge.stop();

// the helper does not take the plugin's word for where the credentials go
for (const connection of [{ target: '127.0.0.1' }, { mode: 'discover', target: '', server: 'example.com' }, { brand: 'Dahua' }]) {
  await assert.rejects(open(connection).discover(), /Check the address/);
}
while (closed < 4) await new Promise((done) => setTimeout(done, 20));
console.log('Hikvision PASS: the helper answers, gives one-time addresses and ends with the plugin');
