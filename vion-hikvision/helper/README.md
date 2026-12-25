# Hikvision video helper

The program in `../binary` that the plugin starts for every Hikvision device. It signs in to Hik-Connect, lists the
channels of an account and brings their video, or takes it over RTSP in the local network. The plugin talks to it over
stdin and stdout (`packages/camera-link/bridge.ts`); video is served on a loopback port against one-time addresses.

Dahua uses another program with the same protocol, built by `packages/camera-link/build.mjs` from the VION go2rtc
checkout.

```
npm run bridge        # all six programs and their licences into ../binary
npm run test:bridge   # tests; no account and no device needed
```

## The way of the video

1. `hik/account.go` signs in at the server of the account's country. Only hosts of `hik-connect.com` and
   `hik-connectru.com` get the credentials, also when the service names another one. After a refusal the account is left
   alone for five minutes.
2. `hik/direct.go`, `hik/session.go`: a direct P2P connection to the device, see `hik/PROTOCOL.md`. H.265 only.
3. `hik/relay.go`, `hik/relayed.go`: the vendor's relay, used when the service refuses a direct connection or no video
   comes in 12 seconds. H.264 and H.265 in RTP, G.711 sound. The connection between the relay and VION is plain TCP: the
   vendor's own encryption of it is not documented. The device is not asked for a direct connection again for an hour.

Not supported: devices with video encryption on, video as an MPEG program stream, recordings of the device, talking.

## Where it comes from

`hik/session.go`, `v3.go`, `hikrtp.go`, `frame.go`, their tests and `PROTOCOL.md` are taken from
`pkg/ezviz` of https://github.com/pedropaulovc/go2rtc, commit `b5c61c18c26710d93c47e8efec9dc7ec14205c54` (MIT, see
`hik/LICENSE-go2rtc`), and changed: timeouts end the bring-up, a refusal of the P2P servers is recognised, silence ends
the view. `account.go`, `discover.go` and `direct.go` are rewritten after the same source. The framing of the relay
follows pyezvizapi (`hik/LICENSE-pyezvizapi`).
