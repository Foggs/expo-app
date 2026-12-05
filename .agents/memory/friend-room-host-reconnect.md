---
name: Friend room host reconnect
description: Rules for keeping a shared room code alive when its host's connection drops.
---

Only a code room (created with create_room) waits for its host after a dropped connection. An explicit leave_room closes it at once, and rooms reserved by an accepted invite never wait. A friend who tries the code during the wait is told the host is reconnecting. The host gets the code back by player identity, not by connection, so a new connection can take over even while the server still thinks the old one is open.

**Why:** Phones switching networks leave half-open sockets that the server only notices after a heartbeat timeout. Matching by connection would refuse the host's own return. Invite rooms already have their own short timeout and retry flow.

**How to apply:** Any new "host left" path must say whether it is a deliberate leave or a lost connection. Every check of the wait deadline must also run when a join or resume message arrives, not only in the periodic cleanup, because cleanup can run long after the deadline.
