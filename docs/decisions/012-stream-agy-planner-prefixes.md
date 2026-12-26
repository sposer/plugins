# ADR-012: Stream growing AGY planner prefixes

Accepted 2026-12-27 at the owner's request for 200 ms polling. This changes the reply source in [ADR-011](011-observe-active-agy-planners.md), not its inactivity rule.

## Context

AGY 1.6.4 exposes cumulative thinking and text in its active SQLite planner before writing the transcript. Terminal repainting loses Markdown and truncates long reasoning. A configurable Gemini API endpoint can relay ordered events but is not the Google account path used by this plugin. A planner can contain both visible text and a tool call; the text does not end the turn.

## Decision

Use the existing turn loop to sample the latest active planner read-only every 200 ms after the complete input matches. Send only additional thinking and text for that step. The completed transcript supplies any remainder and owns usage and completion. Keep the first client call's preamble in the response history; only MCP can deliver the call.

## Consequences

The [stream](../../packages/agy-cli/README.en.md#native-tui) can start before usage is known. Errors before any visible output retain their HTTP status. Errors after that, including incompatible completed prefixes, end the SSE response with an error. Database or decoding failures alone leave the transcript path available. Non-streaming clients still receive one JSON response.

A single frame containing text, thinking and text produced the same planner bytes as thinking followed by both text parts. Preserve observed changes in order, sending thinking first when both grow in one sample. Revisit this convention if AGY provides ordered parts for each native step.
