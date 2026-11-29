# ADR-006: Recover recorded AGY turns without replaying them

Accepted 2026-11-29 for the local AGY plugin. This extends [ADR-004](004-resume-kept-agy-conversations.md) to recorded failures and replaces the aggregate refusal in [ADR-003](003-refuse-oversized-agy-prompts.md) with a per-submission budget.

## Context

A failed native turn lost its private directory. Returning a late tool result therefore started AGY with all client history, even when the new result was small. A production retry attempted to paste 415,371 bytes at a 114,688-byte limit. Isolated tests with AGY 1.5.20 showed that `--conversation` preserves recorded tool steps, but cannot reattach a pending MCP call from a dead process. AGY can also redraw a previous error at startup and can truncate an oversized editor submission before the model sees it. `agy conversations` has no non-generating history import.

## Decision

Keep native directories after AGY records an input, including on failure. Use one process-local LRU of 256 successful and failed conversations by default. Match retries to the same scope, history and exact client tool IDs. A retry continues from the recorded conversation; supply a late or unrecorded tool result as new input, not by rerunning that tool. Return a new upstream error to the client rather than automatically replaying after a submitted input.

When the rendered prompt exceeds the byte budget, split it into bounded, ordered submissions to the same native conversation. Only the final submission gets client tools and images and supplies the reply. If an intermediate batch was recorded before failing, retain its cursor with the conversation. An exact retry sends only the remaining batches. The original per-submission verification still applies.

## Consequences

AGY calls the model once per batch, so large replays cost more than one native continuation. Batching bypasses the editor limit, not the model's total context limit. Retention consumes local disk while the plugin host is alive, not a running terminal per conversation. After eviction or a plugin host restart, the client history can be replayed in a new conversation but the original MCP call cannot be restored.

See the [plugin configuration](../../packages/agy-cli/README.en.md#environment-variables).
