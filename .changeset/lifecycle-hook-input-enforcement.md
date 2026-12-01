---
"@openrouter/agent": patch
---

Parse tool arguments through `inputSchema` before emitting `PreToolUse` (as well as `PermissionRequest`, `PostToolUse`, and `PostToolUseFailure`) so hooks inspect the same defaulted, coerced, and transformed values that `execute` receives, and support structured content-array user messages (`input_text` / `text` blocks and multimodal arrays) in `UserPromptSubmit`.
