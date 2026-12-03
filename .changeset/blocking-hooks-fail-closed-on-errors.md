---
"@openrouter/agent": patch
---

Fail closed when a blocking hook fails. Outside strict mode, a `PreToolUse` or `UserPromptSubmit` emit used to report `blocked: false` when its payload failed validation, and a throwing handler, matcher or filter (or a handler returning an invalid result) was logged and skipped, so a crashing deny guard let the tool run. These cases now stop the chain and return `blocked: true` with a new `blockReason` field; the tool gets the usual blocked output and does not run. Non-blocking hooks keep logging and continuing, and `throwOnHandlerError: true` still re-throws.
