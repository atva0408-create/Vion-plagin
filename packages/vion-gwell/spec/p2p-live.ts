// The live P2P probe against the real panel: the cloud sign-in, the session and the queries — does the panel
// answer them? The twin of the Python probe's flow (gwell_ring4.py): the login, the client and its asks.
//   npx tsx spec/p2p-live.ts [watchSeconds]
import { readFileSync } from 'node:fs';

import { APP_KEYS, LOGIN_URL, buildLoginRequest, parseLoginResponse, phoneUuid } from '../src/account.js';
import { GwellClient } from '../src/client.js';
import { withTimeout } from '../src/util.js';

const SEC = 'D:/xvc/nvr/rubetek/secret';
const acc = JSON.parse(readFileSync(`${SEC}/gwell-account.json`, 'utf8')) as { email: string; password: string; region?: string };
const panel = JSON.parse(readFileSync(`${SEC}/rv3430.json`, 'utf8')) as { device: { natural_id: string; custom_data: { password: string } } };
const region = acc.region ?? 'RU';
const devId = Number(panel.device.natural_id);
const devPw = panel.device.custom_data.password;
const watchSec = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 60;

const uid = phoneUuid(`vion-p2p-live-${acc.email.trim().toLowerCase()}`);
const signed = buildLoginRequest(APP_KEYS, acc.email, acc.password, {
  uniqueId: uid,
  loginRegion: region,
  language: 'en',
  region,
  area: region,
});
const resp = await fetch(LOGIN_URL, { method: 'POST', headers: signed.headers, body: signed.body });
const account = parseLoginResponse(await resp.json());
console.log(`logged in: userId=${account.userId} area=${account.area ?? '-'}`);

const pushes: string[] = [];
const client = new GwellClient(account, devId, devPw, {
  listener: {
    calling: (dev) => pushes.push(`CALLING dev=${dev}`),
    mesg: (dev, payload) => pushes.push(`MESG dev=${dev} len=${payload.length}`),
    online: (ok) => pushes.push(`online=${ok}`),
  },
});
await client.start();
console.log('session up:', client.alive);

const brief = (value: unknown): string => {
  const s = JSON.stringify(value);
  return s.length > 220 ? `${s.slice(0, 220)}…` : s;
};

const ask = async (name: string, fn: () => Promise<unknown>): Promise<void> => {
  const at = Date.now();
  try {
    const out = await withTimeout(fn(), 8000);
    console.log(`${name}: OK in ${Date.now() - at} ms —`, brief(out));
  } catch (error) {
    const e = error instanceof Error ? error : new Error(String(error));
    console.log(`${name}: ${e.name} — ${e.message.slice(0, 90)}`);
  }
};

await ask('getDeviceStatus', () => client.getDeviceStatus());
await ask('getDeviceVersion', () => client.getDeviceVersion());
await ask('dayList', () => client.dayList(new Date()));
await ask('recordList', () => client.recordList(new Date()));
await ask('getSdCardInfo', () => client.getSdCardInfo());
await ask('callParams', () => client.callParams());
await ask('openDoor', () => client.openDoor());

console.log(`watching ${watchSec} s for pushes (press the panel button)…`);
await new Promise((resolve) => setTimeout(resolve, watchSec * 1000));
console.log('pushes:', pushes.length ? pushes.join(' | ') : '(none)');
await client.stop();
console.log('session down:', !client.alive);