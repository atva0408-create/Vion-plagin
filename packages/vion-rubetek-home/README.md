# @vionvision/rubetek-home

Supply clientSecret through RubetekHomeClient.open or RubetekAuth from a server-side secret store before verifying a code. Existing token refreshes do not require a new sign-in. Keep request URLs out of logs.

The Rubetek smart-home SDK for VION plugins: the CCC and IOT clouds of rubetek.com behind one client — the
account sign-in with its token refresh, the house devices with their states and custom data, the relays and
their unlock, the parameter writes and the device watch. The home half of the Rubetek ecosystem next to the
panel SDK (`@vionvision/gwell`); the consumers bundle it, it is not published.

## What the clouds answer

| Endpoint | Cloud | What it gives |
|---|---|---|
| `v5/user`, `v6/houses`, `v6/houses/{H}/devices`, `…/events` | CCC | the profile, the houses, the live device list (custom_data, state, online), the events — empty in practice |
| `api/personal/v1/homes/{H}/devices`, `…/relays`, `relays/{id}/unlock`, `devices/{D}` PATCH, `webrtc_token` | IOT | the IOT device list, the relays, the door unlock, the writable surface, the WebRTC tokens — 403 today |

The events endpoint stays empty, so `watchDevices` diffs the live device list instead — the change of an
`online`, `updated_at` or `state` field is the event.

## Sign-in

The app's OAuth client, the code request (flash call, email or SMS) and the two-step exchange: the code becomes
the IoT token, the IoT token becomes the CCC pair. The refresh swaps the CCC access token (about an hour of
life) and the IoT token behind it. The 401s refresh and go again, the 429s wait the backoff — the retry ladder
of the Python wrapper (`lib/wrapper.py` of the probes).

The tokens are the wire's own snake_case JSON — `secret/tokens.json` of the probes round-trips through a
`FileStore` unchanged; nothing secret is printed.

## Tests

    npm test                          # models, auth and client against a fake cloud
    npx tsx spec/live.ts [houseId]     # the real clouds, the tokens from secret/tokens.json