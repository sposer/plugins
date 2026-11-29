# ADR-007: Hand off a pending AGY call to a new native turn

Accepted 2026-11-29 for the local AGY plugin. This extends [ADR-004](004-resume-kept-agy-conversations.md) and [ADR-006](006-recover-recorded-agy-turns.md).

## Context

A result can complete a live MCP call, but a new user instruction is not a tool result. The bridge used to choose full replay before closing the live turn. By the time the recorded conversation entered the retention cache, the replacement request had already missed it. The cache also indexed a pending call by its exposed ID, while a user changing direction without a result did not look up that ID.

## Decision

Keep direct delivery for an ordinary matching result. If a replacement needs a new terminal, validate its input before closing the live turn. After that turn closes, try the retained native conversation under the same account, scope, instructions, model, effort, working directory, history and exposed call ID. A scoped user task can identify the pending call from the assistant history without supplying a result. Keep that exact ID on retries if the replacement fails after recording the new task. While a recorded call is closing, only one request can take it over; a competing handoff gets the existing busy response. Deliver the actual new input once; neither manufacture a result nor write the new task to the old socket. Edited history or an unrelated call cannot claim the pending conversation. Unread replies alone do not establish that the client saw them.

For an interrupted multi-batch input, the recovery key identifies the request. The cursor additionally verifies the ordered, framed submissions already recorded, not the unsubmitted suffix. Do not skip a batch whose recorded bytes or boundaries differ.

## Consequences

A matching handoff can send just the tail even when replaying the original history would take several model calls. It uses the existing bounded conversation cache and does not keep another process or transcript copy. Eviction, restart or absence of a recorded input can still require replay. This does not promise a particular upstream cache-read count.
