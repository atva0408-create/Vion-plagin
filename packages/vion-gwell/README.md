# @vionvision/gwell

The Gwell/Yoosee P2P SDK of the VION plugins: one package for whoever meets a Gwell panel — the doorbell and
camera panels of the Gwell platform, the Rubetek RV-3430 among them. The consumers bundle it (`file:` dev
dependency, esbuild inlines it); it is never published.

| Module | What |
|---|---|
| `client.ts` | `GwellClient`: the P2P session with one panel — the meeting with the servers, the certify and its key exchange, the heartbeat, the device queries (`dayList`, `recordList`, `callParams`) and the pushes of the panel (`mesg` — a press or an alarm, `calling`, `forward`, `online`). The media path (KCP over the relay pings) is not ported yet — the call stops at the parameters. |
| `account.ts` | the cloud sign-in: the app keys, the signed login and device-list requests, the parsed account the P2P session runs on |
| `cloud.ts` | the P2P layer: the frame codec, the account's words, every builder and parser of the protocol |
| `gute.ts` | the gute frame: header, checksum, device messages, record and day lists |
| `relay.ts` | the relay frames, the pings and the call parameters of the media path |
| `lan.ts` | `LanPanel`: the panel's LAN port (UDP 51880) — the settings and device-info reads behind the DES password block; on the RV-3430 the answers are acks only, what they give is the liveness of the panel |
| `crypto.ts` | RC5, DES, the password folds, the gute and mtp ciphers |
| `rsa.ts` | the one RSA operation of the protocol (PKCS#1 v1.5, exponent 3) |
| `bytes.ts` | the byte helpers of the protocol |

Provide server-side credentials with VION_GWELL_APP_ID, VION_GWELL_IOT_APP_ID and VION_GWELL_APP_TOKEN or pass an AppKeys object from a secret store. The SDK never starts a listener on import.

```ts
import { appKeysFromEnvironment, GwellClient, buildLoginRequest, parseLoginResponse } from '@vionvision/gwell';

const login = buildLoginRequest(appKeysFromEnvironment(), email, password, {
  uniqueId, loginRegion: 'RU', language: 'en', region: 'RU', area: 'RU',
});
const account = parseLoginResponse(await postLogin(login));          // once; keep the account, it re-logs cheaply
const client = new GwellClient(account, deviceId, devicePassword, {
  listener: {
    calling: (devId) => ring(devId),                                  // the doorbell button
    mesg: (devId, payload) => alarm(devId, payload[0]),               // a press or an alarm, the command is the first byte
    online: (ok) => track(ok),
  },
});
await client.start();
const recordings = await client.recordList(new Date());              // the panel's SD, when it has one
await client.stop();
```

The video, the microphone and the talk of these panels are not the SDK's: they are the panel's RTSP
(`rtsp://<host>:554/onvif1` and `onvif2`, UDP transport) and the `yoosee://` talk source — the consumers already
speak those.

The protocol follows the `gwell` package of the yoosee_cloud integration for Home Assistant (MIT), itself a
reimplementation of the official GWP2P SDK of Gwell; the LAN wire format follows the probes of the RV-3430 and the
PROTOCOL.md of ha-gwell-ipcam. Every cipher and frame builder here is checked byte for byte against the Python
implementation (the `spec/*-vectors.json`).

Checks: `npm install`, `npm run build` (types), `npm run lint`, `npm test`.
