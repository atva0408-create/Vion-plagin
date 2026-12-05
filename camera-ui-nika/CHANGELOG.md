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
