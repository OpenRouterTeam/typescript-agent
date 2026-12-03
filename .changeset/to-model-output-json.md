---
'@openrouter/agent': patch
---

`toModelOutput` can now return `{ type: 'json', value }`, and that value is what the model receives on every tool result path (direct round, background grace settle, approval resume, and auto-approved calls persisted while a batch waits for approval). Previously a `json` result was ignored and the raw `execute` result was sent instead. A `toModelOutput` that returns any other type now fails the call instead of sending the raw result.
