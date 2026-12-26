# VION NVR

VION's own video recorder: it records your cameras and keeps the archive on your own server.

## What it does

- Records each camera continuously, on event (with the seconds before and after it) or on request: a manual recording runs 1 to 120 minutes, 5 by default.
- Shows the archive on a timeline with a calendar of recorded days, pause, speed and preview pictures.
- Keeps detection events with thumbnails, filters, favorites and a heatmap.
- Joins events of one visit from several cameras into an episode, for example a person walking from the gate to the door.
- Exports a section as MP4, as a timelapse, or several cameras at once as a ZIP file.
- Can have the assistant model describe events: you find them by text in "AI Search" and get the description as a notification.
- Finds what happens in the recordings by any phrase, such as "a person fell down", with the VION Video service on your own machine with an NVIDIA card.

## What you need

- The VION Cloud plan of the server owner decides how many cameras may record and how long the archive is kept. A server not linked to VION Cloud uses its local limits.
- For AI descriptions: an assistant model that understands pictures (Settings → Assistant) and permission for VION NVR.
- For the search by actions: a machine with an NVIDIA card in the home network and the VION Video service on it.

## Settings

- "Keep recordings, days": older video and events are deleted automatically, except favorites; not longer than the plan allows. A single camera can have its own period in its settings.
- "Keep high resolution, days": the high-resolution video goes earlier and the low-resolution one stays, so the same disk holds more days.
- "Video of favorites, GB": how much video of favorite events stays past the period.
- "Archive limit, GB" and "Minimum free space, %": when the archive exceeds the limit or less space is free, the oldest recordings are deleted.
- "Record audio": saves the sound of the cameras in the archive; off by default.
- "Address of the VION Video service" and its key: turn the search by actions on; the state below them shows whether the service answers and how much of the archive it has looked at.

## Checking an older archive

Run `node scripts/check-archive.mjs "path/to/nvr.db"` on a consistent backup. The command opens SQLite read-only and reports how many episode links reference missing events or episodes. It also reports episodes without members and the number of pending file removals, if the archive has a cleanup queue. It leaves records and files unchanged.
