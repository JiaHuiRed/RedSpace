Track work that needs a persistent list. Each call replaces the entire list. Keep user commands verbatim, including flags, arguments and order.

Keep one item `in_progress` while work remains. Mark it `completed` only when the work and required checks are done. For blocked or partial work, keep it active and record the blocker. Omit hierarchy fields for flat lists.

For a tracked fix and build, send both items after the fix. Sending only the build drops the fix from the list.
```json
{"todos":[{"content":"Fix","status":"completed","priority":"high"},{"content":"Build","status":"in_progress","priority":"high"}]}
```
