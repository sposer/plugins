# ADR-003: Refuse AGY prompts over the byte budget instead of cutting them

Accepted 2026-11-29 for the local AGY plugin implementation.

## Context

Each new native turn pastes the client's whole conversation into AGY's editor, including the replays of [ADR-002](002-replay-results-of-lost-agy-turns.md). AGY 1.5.19 limits one request by UTF-8 bytes, independent of lines or characters. In an isolated container with the real binary and a loopback model endpoint, a 140 KB request reached the model whole. From 191,999 bytes on, the model received about 192 KiB ending in `<truncated N bytes>`; at 1 MiB the request did not reach the model. The limit comes from AGY's session policy (`max_user_request_bytes`), and pasting in 100 KB chunks still failed at 200 KB, so the plugin cannot lift it.

To stay below that limit, the plugin kept each prompt within a 112 KiB budget by clipping large history blocks to their head and tail and replacing older messages with omission notes. The client saw none of this. It kept replaying its full history while the native model answered without context the client still held, and in production that model repeatedly re-read files it had already read.

The plugin also confirmed each submitted turn by requiring AGY's recorded request to start with the exact pasted text. AGY 1.5.19 drops format, private-use, unassigned and replacement characters, such as U+200B, U+200D, U+FEFF and U+E000, before it records the request and sends it to the model. A turn whose prompt carried one failed with HTTP 502 after its model step had run; after 0.1.100 was released, 70 submit-phase 502s came from 10 routes in 2 sessions.

## Decision

Send the whole conversation. Before starting a native turn, refuse a prompt whose UTF-8 size exceeds `AGY_BRIDGE_MAX_PROMPT_BYTES` (default 112 KiB) with HTTP 400, `code: "context_length_exceeded"` and a message containing "prompt is too long", the signals clients use to compact their history and retry. The default keeps a margin below AGY's own cut. Announcing a cut instead was rejected, because the client could not restore the cut context and would not compact.

Accept a recorded request that differs from the submitted one only by missing non-ASCII characters, after expanding tabs on both sides; every ASCII character must still match in order. AGY's dropped set follows its own Unicode tables, so the plugin does not list it. Any other difference still returns 502, and the turn event records where the two texts part by offset and code point, without either text.

Keep trimming the prompt's outer whitespace. AGY trims the request itself, including non-ASCII spaces, so pasting the whitespace only produces a mismatch.

## Consequences

A conversation over the budget fails until the client compacts it, instead of continuing on a silently shortened history. A client that does not compact on context-length errors needs a new conversation, or the operator can raise the budget while it stays below AGY's limit. A request that AGY cuts still fails the transcript check, because its truncation marker breaks the ASCII order.

Configuration is described in the [AGY plugin README](../../packages/agy-cli/README.en.md#environment-variables).
