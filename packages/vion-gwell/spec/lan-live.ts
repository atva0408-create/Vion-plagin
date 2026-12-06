// The live LAN probe: the panel's own UDP 51880 port — is it alive, and what does it ack with.
// The password comes from the secret record of the panel (never stored here).
//   npx tsx spec/lan-live.ts [host]
import { readFileSync } from 'node:fs';

import { LanPanel } from '../src/lan.js';

const secret = JSON.parse(readFileSync('D:/xvc/nvr/rubetek/secret/rv3430.json', 'utf8')) as {
  device: { custom_data: { password: string } };
};
const host = process.argv[2] ?? '192.168.10.214';

const panel = new LanPanel(host, secret.device.custom_data.password, { timeoutMs: 2500 });
await panel.start();
const ping = await panel.ping();
console.log(`ping ${host}:51880 ack:`, ping ? Buffer.from(ping).toString('hex') : '(silent)');
const info = await panel.deviceInfo();
console.log('deviceInfo ack:', info ? Buffer.from(info).toString('hex') : '(silent)');
await panel.close();