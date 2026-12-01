# ADR-009: Inject oversized AGY prompts in one invocation and reuse compatible live PTYs

Accepted 2026-12-01 for the local AGY plugin implementation. This supersedes the multi-batch preloading and `AGY_BRIDGE_MAX_PROMPT_BYTES` budget of [ADR-006](006-recover-recorded-agy-turns.md) (and the batch-cursor rule of [ADR-007](007-continue-interrupted-agy-tool-turns.md)), and extends [ADR-004](004-resume-kept-agy-conversations.md) to reuse compatible live PTYs within the shared process limit.

## Context

Under [ADR-006](006-recover-recorded-agy-turns.md), prompts exceeding `AGY_BRIDGE_MAX_PROMPT_BYTES` (default 112 KiB) were split into sequential native turns in one conversation, with text-only preload turns preceding the final tool-enabled turn. Each preload batch triggered an extra model generation and acknowledgement, required batch-cursor tracking across retries ([ADR-007](007-continue-interrupted-agy-tool-turns.md)), and ran before the final turn even though AGY freezes a conversation's agent instructions on its first turn.

Isolated measurements on AGY 1.5.21 established the single-input limit directly:

- A single `USER_INPUT` of 134,109 bytes arrived complete at the model.
- A single `USER_INPUT` of 415,371 bytes reached the model with the tail replaced by `<truncated 223764 bytes>`.

On a disconnected native PTY against a loopback model endpoint, AGY's official `PreInvocation` hook (`injectSteps` with `userMessage` entries) delivered 423 KB intact in one model call. AGY recorded each injected step in `transcript_full.jsonl` with `source="SYSTEM_SDK"` while sending it to the model as role `user`, and a subsequent `--conversation` disk resume contained the payload once.

Separately, [ADR-004](004-resume-kept-agy-conversations.md) stopped the AGY process after every turn because keeping one process per retained conversation (64–256 entries, at ~105–140 MiB private heap each) would exhaust host memory. Bounding idle live processes inside the existing `AGY_BRIDGE_MAX_PROCS` slot limit (default 16) avoids the ~0.5 s cold-start cost on ordinary continuations while keeping resident process count strictly bounded.

## Decision

### Single-invocation `inputSteps` for oversized prompts

Use a fixed 144 KiB (`144 * 1024` bytes) per-step cap (`STEP_BYTES` in `input-steps.mjs`), well below AGY's single-`USER_INPUT` truncation point (~192 KiB). This bounds each individual native step, not the total request size or the model's context window.

Remove `AGY_BRIDGE_MAX_PROMPT_BYTES`, `history-batches.mjs`, `batchPlan`, intermediate preload turns, model acknowledgements, and batch-cursor recovery.

- When the rendered input fits within 144 KiB, submit it directly as the pasted `prompt` with no `inputSteps` and no `PreInvocation` hook.
- When the rendered input exceeds 144 KiB, split it on UTF-8-safe, line-aligned boundaries (with an 8 KiB newline lookback) into ordered `inputSteps` whose concatenation reproduces the original rendered bytes verbatim. Paste a short carrier prompt containing no client data, and stage `inputSteps` in `.agents/input-steps.json` (`{ injectSteps: [{ userMessage }, ...] }`, mode `0600`) with a one-shot `PreInvocation` hook (`magpie-input`) in `.agents/hooks.json` that outputs the literal JSON and deletes `.agents/input-steps.json` on first read, preserving any default-agent `PreToolUse` gate.
- Keep the agent's instructions independent of the first turn's tool count. A later disk resume may add or remove tools; the current catalog and permissions, not a frozen instruction, control what it can call.
- On custom agent `main`, set `inheritCustomizations: true` only for launches that stage `inputSteps` so AGY loads the workspace hook; normal launches keep `inheritCustomizations: false` and clear `.agents/hooks.json` and `.agents/input-steps.json`.
- `Transcript` requires the `USER_EXPLICIT` carrier followed in order by every `SYSTEM_SDK` `USER_INPUT` step before setting `submitted = true`. Client tool calls stay gated until all steps are confirmed. A multi-step turn that fails before all steps are confirmed (`partialSubmission`) is neither retained for retry nor auto-replayed.

### Compatible live PTY reuse within `AGY_BRIDGE_MAX_PROCS`

Cold start prefers a single submission. After a completed turn with conversation retention enabled (`AGY_BRIDGE_MAX_CONVERSATIONS > 0`), keep the live PTY idle alongside its kept disk directory.

- Active turns, idle live PTYs, and closing live processes share `AGY_BRIDGE_MAX_PROCS` (default 16).
- An ordinary continuation reuses the live PTY, its stable MCP token, and its transcript byte offset when the process is alive and ready, the turn carries no `inputSteps`, and the full compatibility signature matches (executable path, account credentials, effective environment, scope, instructions, model, effort, agent mode, working directory, tool catalog, and control port).
- Any dead, cooled/recycled, or incompatible process — and any turn carrying `inputSteps`, which needs fresh workspace hook and frontmatter setup — closes any incompatible live handle and falls back to cold `--conversation` disk resume.
- When all slots are full and a new process is needed, cool the least recently used idle live process back to a cold resumable disk directory first, then wait for any closing live handle, then evict the oldest detached pending-tool turn beyond 30 seconds before returning HTTP 503.

## Consequences

Oversized inputs reach the model intact in a single generation with bytes and `user` role preserved, avoiding extra preload model calls, model acknowledgements, frozen first-turn agent instructions, `AGY_BRIDGE_MAX_PROMPT_BYTES` configuration, and batch-cursor state.

Ordinary continuations skip ~0.5 s AGY process startup while live process count stays capped by `AGY_BRIDGE_MAX_PROCS`, and cooling preserves the disk conversation for cold resume rather than dropping history.

Multi-step input still does not enlarge the model's context window, always starts a fresh process (cold start or cold disk resume) instead of reusing an idle PTY, and relies on AGY's `PreInvocation` `injectSteps` hook format and `source="SYSTEM_SDK"` transcript rows. Incomplete multi-step submissions return the error without automatic replay or retention so input steps are never double-injected.

Behavior is described in the [AGY plugin README](../../packages/agy-cli/README.en.md#native-tui).

## Alternatives

- **Keep multi-batch preloading ([ADR-006](006-recover-recorded-agy-turns.md))**: Rejected because every batch costs a separate model generation and acknowledgement, requires batch-cursor recovery, and runs before the final turn while AGY freezes agent instructions on the first turn.
- **Keep a configurable `AGY_BRIDGE_MAX_PROMPT_BYTES` knob**: Rejected because 144 KiB is an internal per-step safeguard against AGY's ~192 KiB `USER_INPUT` truncation, not a client request budget, and operator misconfiguration previously triggered avoidable `context_length_exceeded` errors or silent truncation. Revisit when AGY raises or removes its per-`USER_INPUT` limit or adds a direct multi-part input channel.
- **Reuse an idle live PTY for turns with `inputSteps`**: Rejected because `PreInvocation` hooks and custom-agent `inheritCustomizations` frontmatter are read at launch; falling back to cold resume for rare oversized continuations guarantees clean hook staging and cleanup.
- **Run a separate unbounded pool of idle PTYs**: Rejected for the memory cost measured in [ADR-004](004-resume-kept-agy-conversations.md) (~105–140 MiB private heap per idle process); sharing `AGY_BRIDGE_MAX_PROCS` with LRU cooling bounds memory while keeping disk resume available.
