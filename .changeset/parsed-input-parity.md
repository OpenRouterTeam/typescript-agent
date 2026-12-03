---
"@openrouter/agent": patch
---

`nextTurnParams` callbacks now receive the tool input after `inputSchema` parsing (the same value `execute` gets) instead of the raw model arguments. Doom-loop detection now fingerprints tool calls on that parsed input, so repeated calls that the schema normalizes to the same value are counted as repeats. Tool hook payloads keep the raw `toolInput`; the docs now state this and show how to parse it before an allow or deny check.
