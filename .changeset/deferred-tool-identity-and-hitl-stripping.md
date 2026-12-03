---
"@openrouter/agent": patch
---

Bind pending async tool tasks to the owning tool's schema fingerprint (`toolFingerprint`) so a different tool instance with the same public name and a looser `outputSchema` cannot settle another tool's pending task via `.resolve()`/`.fail()`/`.cancel()` or `resumeToolResults()`, and serialize Zod-validated `outputSchema` data (`validation.data`) in HITL `invokeOnResponseReceived` and `computeHitlItemOutput` so stripped fields are not forwarded to the model.
