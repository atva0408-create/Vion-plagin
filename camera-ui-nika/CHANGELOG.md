## [0.5.0]

- NIKA can ask the recorder: what the cameras saw, who came and when, whether everything records («кто подходил к калитке после обеда?»). VION looks into its cameras and archive with its own assistant and answers in one to three sentences; it only reads. She also knows whether the guard is on and which automations there are
- NIKA can turn the guard on, record a camera for some minutes, turn the notifications off for a time and run an automation. Each of these is off until the administrator ticks it in «What NIKA may ask VION»
- The guard goes off only after an answer in VION, whatever «Permissions asked by voice» says. Quiet notifications and automations wait for it as more screen time does
- NIKA is reached through the VION Home bound to VION by a code: «Connect NIKA → Through VION Home». She may then live in another place than VION, her address is not needed
- Needs a VION server with the recorder's commands; an older one says that it has to be updated

## [0.4.2]

- NIKA no longer says the intercom's ring notice («Звонок: Вызывная панель. Незнакомый посетитель») when she is connected: the door event `ring` reached her and she announces the ring herself, so two phrases sounded in a row. A NIKA that is not connected tells VION so, and VION sends the notice another way. The intercom's other notices (a panel offline, a call answered by the agent) she says as before

## [0.4.1]

- Commands added by a newer plugin reach NIKA although «What NIKA may ask VION» was saved before them: one that only reads is added to the choice (and said in the log), one that gives something waits for a parent to tick it. The choice is kept as a list, so every later command stayed off on a VION that had saved it once: NIKA got 4 commands of 13, the door visits among those she never got
- NIKA no longer says the server's notices about itself (updates of plugins and the server, a plugin that crashed, the cloud sign-in, a restore): she read «Plugin Update. New plugin updates available» aloud at home, in English. What happens at home (the door, zone rules, event levels, care) she still says

## [0.4.0]

- NIKA reads the intercom's visits (DOOR.md 5a): the list, one visit with what was said at the door, and the address of a visit's file to fetch (15 minutes, the full file or a small one). Her own code asks them, her model does not see them; a file still being made, a visit without one and an intercom that is too old are told apart (`not_ready`, `not_found`, `unavailable`). The door event `recorded` reaches her with what the visit's file holds

## [0.3.1]

- A request to NIKA's model says what it is for (`purpose`: the door agent's turn, the owner's words retold, the visit summary, a picture described, or anything else), so her door rule touches the agent's turns only; her voice takes the owner's words as the owner's (DOOR.md 3, 4)

## [0.3.0]

- NIKA at the door (DOOR.md): a NIKA whose hello says she serves `llm` gives her model to VION's assistant, so the intercom's door agent can think with it; one that serves `tts` gives her voice for the agent's phrases at a panel. Her model gets the request as it is — no memory, character or home of hers, nothing kept
- Every ring at a panel reaches her with its snapshot, who was recognized (for the house), the panel camera's streams for a TV, who answered and how it ended
- Two checks on this page: «Ask NIKA's model» (her answer and its time) and «Try NIKA's voice» (how long the sound is and how long it took)

## [0.2.0]

- Care: NIKA can ask VION to look after a child with a camera — what the child does, whether they sleep, whether the room is tidy — on a schedule or right now, and hears when the answer changes or an alarm is raised. Reading and «look now» go at once; making, changing and deleting a task wait for a parent, as more screen time does. Needs VION 2.7.0 or newer; on an older server the commands say that the server has to be updated
- An alarm of care reaches NIKA once, with what her scenario needs to act on it, and is not also said as a notification
- The answer to a request a parent allowed brings what was done with it

## [0.1.0]

- First version: VION finds NIKA on the home network and connects her with a code she says aloud; NIKA says VION notifications; she asks VION about the screen time of VOICE and gives more time (minutes, skipping a break, until a time) with a parent's permission on the phone, on this page or in the chat of the assistant; a journal; tools of the assistant for all of it
