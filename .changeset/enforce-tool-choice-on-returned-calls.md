---
"@openrouter/agent": patch
---

Refuse tool calls outside the dispatched `toolChoice`. `toolChoice` (including a set narrowed through `nextTurnParams`) is only a request to the server, so a server or model that ignored it could still get a withheld tool executed. The engine now checks every returned call against the `toolChoice` it sent for that turn: a call to a tool that `'none'`, a forced `{ type: 'function', name }`, or an `allowed_tools` list did not offer is not executed, skips approval and `PermissionRequest`, and is answered with a denied result, the same as a `PermissionRequest` deny. Manual tools (no `execute`) are still returned to the caller.
