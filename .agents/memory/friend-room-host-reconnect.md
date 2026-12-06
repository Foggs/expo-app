---
name: Friend room host reconnect
description: Rules for keeping a shared room code alive when its host's connection drops.
---

Only a code room (created with create_room) waits for its host after a dropped connection. An explicit leave_room closes it at once, and rooms reserved by an accepted invite never wait. A friend who tries the code during the wait is told the host is reconnecting. The host gets the code back by player identity, not by connection, so a new connection can take over even while the server still thinks the old one is open.

A host who leaves a code they created cannot trust leave_room to arrive (the app may be reconnecting, or its connection may have died without the app noticing yet), so on every such leave the app also opens a separate short-lived connection that asks the server to release the held code (by player identity, like resume). The server always answers so the app knows it can stop retrying. If a friend is already starting a match in that room, the release cancels it: the friend is told the host left and the saved game is marked abandoned. The release must not wait behind the room lock, because a join holds that lock while it saves the match.

**Why:** Phones switching networks leave half-open sockets that the server only notices after a heartbeat timeout. Matching by connection would refuse the host's own return. Invite rooms already have their own short timeout and retry flow.

**How to apply:** Any new "host left" path must say whether it is a deliberate leave or a lost connection. Every check of the wait deadline must also run when a join or resume message arrives, not only in the periodic cleanup, because cleanup can run long after the deadline.

**Testing guest drops:** a joining friend is only "in" a room while the match is being saved, so a test that drops the friend there must hold that save open. Lock the games table from a separate database connection, then rename it inside the same transaction so the save fails once the lock is released, or lock without renaming so the save succeeds and only the join's after-save check (friend still the guest, connection open) can stop the match. To test the host leaving, lock without renaming too.

**Friend leaves mid-save:** the host keeps the reopened code; the saved game is marked abandoned and nobody gets match_found. The drop path already told the host, so the cancel stays silent.

**Drops while a match is "starting":** a match is saved in two steps (create row, then mark active) and the game room exists during the second. A player who goes then ends the game silently (nobody was told about it yet); the save step itself marks the row abandoned afterwards, so its own "active" write cannot overwrite that. Queue matches put the remaining player back at the front of the queue unless they left it meanwhile.
**Testing that second step:** a table lock blocks the insert too, so it cannot hold just the update. Instead add a temporary BEFORE UPDATE trigger (only when the new status is active) that waits on an advisory lock held by a separate connection; drop the trigger afterwards.

**Host drops mid-save:** a friend already joining means the code is not held, so the room closes and the friend hears only "Host left the room." The game-room side of the same drop must stay silent while the match is still starting, or the friend also gets opponent_disconnected (two screens). Tests cover both save steps.
