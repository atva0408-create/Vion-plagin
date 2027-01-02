## [0.4.0]

- Gates, barriers and garage doors: VION knows whether they are open, opens, closes and, where the drive allows it, stops them. Three ways of closing: by itself, by a second relay, by the same button; one button needs a contact, or VION could close the gate on a car. A garage door or a gate of VION Home and other extensions works as a control with a state
- Before a gate is closed, VION looks at the camera: a person or a moving car in the picture is asked about once more. A gate that was told to close and stayed open, or stands open longer than allowed, is told to the household. VION does not replace the photocells of the drive
- A car of the household opens the gate once per arrival. Before, a car parked in the picture could open it again and again, and a visitor beside it was taken for its owner. A zone where cars stop for the gate can be chosen, and an unknown car at the gate can be told. Which of two cars in the picture moves is known with a VION server newer than 2.6.89
- Guest passes for a car: the plates, the time and how many times; with a six-digit code as well or without it
- A gate needs no door panel: a camera that sees it and a relay are enough
- The door journal says who opened or closed what and when, how long it stood open, and what was opened without VION (a key, a remote control, from inside; needs a contact). Administrators read it
- The assistant closes gates, reads the journal, makes passes for cars and sets gates up after a confirmation in the chat

## [0.3.8]

- The memory of a speech model is given back when the model is unloaded after a few idle minutes; before, every conversation at the door could leave a copy of it in memory

## [0.3.7]

- Every request to the model names the camera of the panel. The server decides by the camera's privacy setting whether the model may see the visitor's snapshot, and the request is shown for that camera under Settings → Assistant → Requests to the model.

## [0.3.5]

- The RV-3430 detector groups partially masked tones into one call, even when the audio stream starts partway through a pulse.

## [0.3.4]

- An optional local fallback for the Rubetek RV-3430 starts a call when the panel plays its repeated ringing tone but VION misses the button event. It respects the current mode and requires a panel without linked locks.

## [0.3.3]

- The agent answers the panel before speaking. Taking over a call shares the answer already in progress. Dismissing another monitor no longer cuts off an active conversation.

## [0.3.2]

- The agent is louder at the door, in NIKA's voice and the server's: its phrases are no longer only raised until their peak reaches full scale (which left speech 15–20 dB under it, «тихо слышно» at an RV-3430), but cut under 300 Hz (a panel's small speaker plays nothing there), brought to a speech level of −9 dBFS and held under −1 dBFS by a limiter that looks 1 ms ahead: about 6 dB louder where such a speaker plays, 0.4 % of the sound at the limit

## [0.3.1]

- The agent reads what is said at the door with GigaAM v3 instead of the small zipformer: on a panel's narrow-band sound (8 kHz G.711) it gets about half as many words wrong (10–14 % against 25–29 %), and «Ника, передай привет» of the visit of 2026-12-05 19:01 is read right (the zipformer heard «никак передай привет»). Its pack is 163 MB from the VION models mirror, fetched when the plugin starts (with the agent's voice), not at the first visitor
- NIKA busy saying something of her own (in the home mode she still announces the ring when the agent answers) is asked again every 0.5 s for up to 4 s, and the phrase is hers; only if she is still busy it goes in the server's voice, and the next phrase asks her again. Before, one «busy» put the whole visit in the server's voice for a minute

## [0.3.0]

- Every visit is kept as one file, `visit.mp4`: the panel camera's video of the visit (cut by the recorder, NVR 0.25.5 or later) with the sound heard at the panel from the ring to the end — the visitor, the agent and the owner who took the call by voice, since the panel's microphone hears its own speaker. Made about 75 s after the visit ends (the recorder closes its segment first), the movie header first so it starts playing at once; without video it is the sound alone, without sound the video alone, and the visit says why. It lives as long as the visit. A SIP panel's visits have no sound in it
- NIKA hears «recorded» as the last word of every visit — what the file holds, or why there is none — and reads the visits (who came, when, what was said) and the visit's file on request: a 15-minute address, a small copy (at most 1280×720, ~20 MB for 3 minutes) for Telegram and a TV made once and kept

## [0.2.9]

- The owner's words for the visitor (typed in the call card, or retold by the model) go to NIKA's voice marked as the owner's: her check of the agent's phrases («nothing more than needed») leaves them as written. Her phrases of the owner's words and of the agent's are kept apart

## [0.2.8]

- After a visit ended NIKA hears what it came to: the owners' title and summary of the visit (who came and what they wanted), who was recognized and whether the visitor said anything — for «NIKA, who came?». The end itself does not wait for the summary

## [0.2.7]

- The agent can speak in NIKA's voice: «Voice of the agent: NIKA» on this page. Her phrases come from the NIKA plugin; while she cannot say one (not connected, busy, her plugin missing), it is said in the server's voice and the log tells why. Her model is given to the agent like any model: Settings → Assistant → Plugin access → Intercom
- The agent's phrases reach the panel louder: raised to just under full scale (at most ×8). The owner heard the agent "very quietly" at an RV-3430
- NIKA hears of every ring with its snapshot, who was recognized (for the house only), the panel camera's streams for her TV, who answered and how the visit ended. A code typed without a ring is not sent
- The summary of a visit for the owners asks the model without the name the household knows the visitor by (the directory, Faces); the title names them afterwards. Before, a visitor known by face had their name in that request

## [0.2.6]

- The agent hears the visitor at a panel with narrow-band sound (RTSP or SIP, 8 kHz): utterances are found by loudness over the noise floor instead of silero, which found one word of a whole sentence in an RV-3430's sound and nothing of a visitor who spoke at it, while the recognizer read both. A phrase given to the recognizer is at most 15 s: a 38 s one aborted it with the whole plugin

## [0.2.5]

- The agent holds the panel's talk channel open from before its greeting to the end of the conversation, with silence between its phrases. A panel that took a channel opened for each phrase as a call nobody answered (an RV-3430 through yoosee://) went on calling: its tones over the agent's quiet voice, and the visitor's words never reached the agent

## [0.2.4]

- A visit in the archive names who came when only VION's Faces know them: it read «Unknown visitor» although the panel's camera had recognized the face. The name is written when the call is over, for the owners only

## [0.2.3]

- The door agent never tells a visitor how the household wrote them down: a face or plate known from the directory gets a polite greeting with no name, the model of the agent is told only that the visitor is known, and opening says «Opening.». The name goes only to the owners, in the call and the notice
- A visitor standing close at the panel is no longer taken for «rang and ran»: besides a person detected, any face (an unknown one too) and an event of the panel's camera still going on count as someone there. An RV-3430 showed one face-on at its button while its person detector found nobody, and the agent hung up on them
- A call and its notice name a face VION knows (Faces) when the intercom's people directory has nobody for it

## [0.2.2]

- A speech model of the door agent is no longer unloaded while a phrase is being said or recognized with it, and the objects of a recognition are kept until it ends
- The voice activity of the agent's listening is reset between phrases before the sample counters of sherpa-onnx overflow (2^31 samples, 37 hours), as in VOICE 0.5.5

## [0.2.1]

- The name is written VION

## [0.2.0]

- Rights per camera: a user limited to some cameras (Settings → Users) uses the panels of those cameras — their calls, doors, visits, guest codes and instructions — and nothing of the others; answering a call or speaking to a visitor needs the right to talk. Before, the server shut such a user out of the whole intercom, their own cameras' panels too. Every notice about a panel carries its camera, so the server tells only those who see it. Needs VION 2.6.15

## [0.1.0]

- First version: calls from door panels to the web interface and the phones (the first who answers gets the call), the door agent that talks to visitors by the owner's instructions, modes of the house, opening by a person, a rule of the people directory, a guest code or an instruction, with a door log, the archive of visits with filters and search, the assistant's tools. Panels: RUBITEK (Action URL, or SIP directly by IP), Dahua, Hikvision, any panel that calls an address, any camera with a doorbell; new models from the catalog
