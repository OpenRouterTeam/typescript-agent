---
'@openrouter/agent': patch
---

A deferred tool result delivered through `resumeToolResults` (or the tool's `.resolve()` method) is now passed through the tool's `toModelOutput` before it is embedded in the `tool_task_result` message. The mapper gets the schema-parsed input of the original call (the raw arguments when parsing fails), and both `content` and `json` mapper values are delivered. Previously the raw output was sent, so a mapper that hid fields was bypassed. A mapper that throws or returns any other type now delivers the task as failed instead of sending the raw result.
