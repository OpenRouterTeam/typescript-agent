---
'@openrouter/agent': patch
---

A background tool result that arrives after `graceMs` is now passed through the tool's `toModelOutput` before it is embedded in the `tool_task_result` message, both when it is delivered during the run and when it is persisted after the run ends. The mapper gets the schema-parsed input (the raw arguments when parsing fails), and both `content` and `json` mapper values are delivered. Previously the raw `execute` result was sent, so a mapper that hid fields was bypassed. A mapper that throws or returns any other type now delivers the task as failed instead of sending the raw result.
