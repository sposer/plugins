# ADR-004: Resume the native AGY conversation of a completed turn

Accepted 2026-11-29 for the local AGY plugin implementation.

## Context

Each new user turn started a fresh AGY terminal and pasted the client's whole conversation into it, and its private directory was removed when the turn ended. The pasted prompt therefore grew with the conversation until it met the byte budget of [ADR-003](003-refuse-oversized-agy-prompts.md), and the model received earlier tool calls and results as transcript text rather than as its own native steps.

AGY can continue a recorded conversation: `--conversation <id>` in the same home directory resumes it, and the next request it sends to the model carries the earlier turns natively. In an isolated container with the real binary and a loopback model endpoint, a resumed turn sent the opening request once and the new prompt as its own request, with no replayed history. The directory of a finished conversation is about 1.3 MB.

Eight idle AGY 1.5.20 processes, each after one turn, were measured in the same kind of container. The first added about 300 MiB to the container, half of it the binary's file pages; each further process added 105 to 140 MiB, almost all private heap, while about 120 MiB of code stayed shared. An idle process used about 0.2% of one core. One process grew from 122 to 168 MiB of private memory over its first six turns of about 5 KB each. A new process reached its prompt in about 0.5 s and used about 0.5 s of CPU to start; a turn on a process already running took under 0.1 s against the fake endpoint.

## Decision

After a turn completes with a reply the client reads, keep its private directory and register it under a key of the account, scope, instructions, model, effort, working directory and the client messages up to and including that reply. A request whose messages extend exactly that history resumes the conversation in a new process with `--conversation` and pastes only the new messages. Any other request, including an edited or compacted history, starts a new conversation with the whole history; the kept one stays until it is evicted.

Keep at most `AGY_BRIDGE_MAX_CONVERSATIONS` conversations (default 64) and evict the least recently used. `0` keeps none, and every turn replays its history as before.

A resumed turn that fails before AGY records the prompt, including a conversation whose transcript is gone, drops the kept conversation and replays the request once with its whole history. A failure after AGY recorded the prompt returns the error without a retry, because model steps may already have run. A turn that does not complete, a reply no request reads and a cancelled request all drop their conversation.

Each private directory names the bridge process that owns it. When starting a new conversation, at most once an hour, the bridge removes directories whose owner process is gone, including those kept by a previous run.

## Consequences

Within one plugin process, a continuing conversation pastes only its new messages, so the byte budget applies to each turn's addition rather than to the whole history, and the model sees its earlier steps natively. After a restart, or once a conversation is evicted, the next request replays its history in a new conversation.

Kept conversations use disk under the system temporary directory, about 1.3 MB each and growing with their length, up to 64 by default.

Configuration is described in the [AGY plugin README](../../packages/agy-cli/README.en.md#environment-variables).

## Alternatives

Keeping each conversation's AGY process running between turns would save the start of a process, about 0.5 s and 0.5 s of CPU per turn, which is small next to a model's own latency. It would hold 105 to 140 MiB or more per conversation instead of 1.3 MB of disk: 64 conversations would need about 8 GiB, more than the memory available to the production host. The bridge also writes the MCP port and token, the client's tool permissions and the account's sign-in for each launch, which a running process would have to keep valid across turns and requests.
