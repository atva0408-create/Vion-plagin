# @vionvision/ring

The doorbell ring SDK of the VION plugins: one watch over the Gwell panels that says **a button was pressed**,
and lets the call that follows go the real way. Three sources, one semantics:

| Source | What it listens to | When it rings |
|---|---|---|
| `sound` | the panel's microphone through go2rtc and ffmpeg (`sh -c "curl … | ffmpeg …"`, 100 ms s16le windows at 8 kHz) | an RMS over `max(×6 of the adaptive median baseline, 500)` that stays loud for 300 ms — door_session's numbers, measured on the RV-3430 |
| `gwell` | the panel's P2P frames through `@vionvision/gwell` | a `calling` frame (the button of the doorbell) and `mesg` device messages, optionally filtered by their command byte |
| `hook` | an HTTP endpoint | `POST /ring` — the panel's own scripts («keyup» → curl), a hand, another system |

The watcher holds the next rings off for `holdOffMs` (90 s by default — door_session's COOLDOWN_S): the call
lasts, and the agent's voice comes back through the same microphone.

```ts
import { RingWatcher } from '@vionvision/ring';

const ring = new RingWatcher({
  listener: {
    ring: (event) => intercom.press(panelId, event.source),
    calling: (devId) => log('the panel calls', devId),
  },
  sound: { go2rtc: 'https://127.0.0.1:2000', stream: 'cui_вызывная_панель_talk' },
  gwell: { account, devId: 5752186, devPassword: '…' },   // or { email, password, region } — it signs in
  hook: { port: 3457 },
});
await ring.start();
```

What rings today on the RV-3430: the **sound** — its microphone hears its own bell, measured 2026-12-04
(RMS 225/208 over the 187–190 floor) — and the **hook**, when the panel's scripts ever get a telnet. The
**gwell** source rings when the panel is awake on the P2P side; its cloud side slept since 2026-12-02, and a
reboot is what wakes it. The video, the microphone and the talk of the panel are not the SDK's: they are the
RTSP of `/onvif1` and the `yoosee://` talk source — the consumers already speak those.

The module map: `ring.ts` — the `RingWatcher` itself (the hold-off, the event, the sources' wiring);
`sound.ts` — the microphone source (the pipeline, the baseline, the sustain); `gwell.ts` — the P2P source (the
sign-in when the account is not given, the frames, the retry); `hook.ts` — the HTTP source; `types.ts` — the
shapes. The specs run every source against a fake: the thresholds on controlled windows, the frames on a fake
client, the hook on a real server.

Checks: `npm install`, `npm run build` (types), `npm run lint`, `npm test`.
