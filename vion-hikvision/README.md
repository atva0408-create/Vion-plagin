# Hikvision

Select Connect Hik-Connect, choose the country of your account and sign in to list channels. The country is the one chosen at registration: an account exists only on the server of its country. Video comes directly from the device (P2P). If its network does not allow that, it comes through the Hik-Connect servers, as in the app; for that the NVR needs outgoing internet access, and the part of the way between those servers and the NVR is not encrypted. If you do not want that, connect by IP. A channel without a camera gives no video. Devices with video encryption turned on in Hik-Connect are not supported: turn it off or connect by IP. Extra checks at sign-in (a picture code, the confirmation of a new device) are not supported. Sign in again with the same account to refresh the list.

On the local network choose Connect by IP, then enter the private IPv4 address, device credentials, channel and RTSP port. Usually channel 1 and port 554 work for a single camera. All channels of the device share credentials and port.

Open Settings → Cameras → Discovered, select a channel and confirm. Supported video formats are H.264 and H.265. Video over the internet depends on the device's upload speed. Install on the same host as the NVR video service.

Check video verifies incoming packets. Verify live view, recording mode and an archive segment. When using the assistant enter credentials only in the confirmation card.

Credentials stay on this NVR for reconnection. Enter them again after moving to another server. Disconnecting stops live video and new recordings. VION keeps the camera and archive. Removing the last channel removes that device’s credentials.
