# ADR-011: Count active AGY planner growth as turn progress

Accepted 2026-12-26 for the local AGY plugin implementation. This extends [ADR-001](001-native-agy-tool-routing.md) without changing the source of reply text.

## Context

AGY 1.6.4 can spend an entire inactivity window generating a single reasoning step before appending a transcript row. In an isolated Linux TUI run, thought chunks every 370 ms kept growing the same planner in the conversation database. The transcript did not advance until the response ended. With a 2 s limit, the transcript-only check cancelled that turn. When the upstream sent nothing, the terminal still repainted its spinner.

## Decision

After the transcript matches the complete input, sample the current conversation's SQLite database read-only in the existing turn loop. On AGY 1.6.4 the latest `steps` row represents an active planner when `step_type = 15` and `status = 8`. Only count a nonempty snapshot after the matched input, then require a larger `length(step_payload)` for that planner or a newer active planner. Remember the high-water mark for this turn, not across resumed turns.

## Consequences

Long reasoning can outlast the [inactivity limit](../../packages/agy-cli/README.en.md#concurrency-and-timeouts). Raising that limit alone would also delay detection of actual stalls. Missing, locked or incompatible databases provide no progress signal; transcript progress and the separate client-tool wait still apply. Each sample closes its connection. No timer runs while a terminal is idle.

Snapshot size is not a token count or an append-only text stream. Terminal repaints can reformat Markdown, and a step with provisional text can end in a tool call. Keep completed transcript entries authoritative for text, thinking and usage, and MCP for tool delivery. Revisit live deltas when AGY exposes ordered output with stable step attribution.
