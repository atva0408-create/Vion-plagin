// A live smoke of the whole watcher: the hook source up on a real port, a POST /ring from outside, and the
// hold-off swallowing the second one. Not a spec — a run: npx tsx spec/smoke.ts
import { RingWatcher } from '../src/ring.js';

const watcher = new RingWatcher({
  listener: {
    ring: (ev) => console.log('RING:', ev.source, ev.info ?? '', new Date(ev.at).toISOString()),
    calling: (devId) => console.log('CALLING:', devId),
    online: (ok, reason) => console.log('ONLINE:', ok, reason ?? ''),
  },
  sound: false,
  gwell: false,
  hook: { port: 3459 },
  holdOffMs: 3000,
});

await watcher.start();
console.log('watcher up, hook on :3459');

const first = await fetch('http://127.0.0.1:3459/ring', { method: 'POST', body: 'keyup at the door' });
console.log('POST /ring ->', first.status, await first.text());
const second = await fetch('http://127.0.0.1:3459/ring', { method: 'POST' });
console.log('POST /ring again ->', second.status, '(the hold-off must swallow it)');
const bad = await fetch('http://127.0.0.1:3459/ring?token=nope', { method: 'POST' });
console.log('POST /ring?token=nope ->', bad.status, '(no token set — it rings)');

await new Promise((r) => setTimeout(r, 3200));
const after = await fetch('http://127.0.0.1:3459/ring', { method: 'POST' });
console.log('POST /ring after the hold-off ->', after.status);
console.log('rings:', watcher.ringCount, 'suppressed:', watcher.suppressionCount);
await watcher.stop();
console.log('smoke done');
