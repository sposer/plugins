# ADR-010: Gate cold-launch tool turns on AGY post-login experiment refresh

Accepted 2026-12-08 for the local AGY plugin implementation. This extends [ADR-001](001-native-agy-tool-routing.md) and [ADR-009](009-inject-oversized-agy-input-steps.md) for cold launches and cold `--conversation` resumes carrying client tools.

## Context

Even after gating cold-launch prompt pasting on the bridge's MCP `tools/list` response flush plus a 200 ms settle window (`0.1.108`), cold turns on AGY 1.5.25 still intermittently ran without client tools: the model either replied without tool calls or attempted a remembered client tool name from resumed history and failed with `GENERIC` `INVALID` `unknown tool: "mcp_bridge_*"`.

Inspection of AGY 1.5.25 startup logs and binary symbols (`store.(*Manager).refreshExperiments`, `store.(*Manager).WaitForExperiments`, and `experiments.(*MendelStateCache).pollLocked`) established the mechanism:

- During startup, AGY's language server polls `ListExperiments` before OAuth credentials load and logs `Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.`.
- The terminal reaches `? for shortcuts` / `CLI ready for user input` in ~0.5–0.8 s, before post-login experiment refresh finishes.
- Roughly 2–3 s later, `store.(*Manager).refreshExperiments` logs `Starting experiment refresh after login`, updates Mendel routing/flags, logs `Experiments refreshed after login`, and calls `async.(*Gate).Open` (~4–5 s after process start on both fresh cold launches and warm-home cold resumes).
- In controlled isolated A/B tests against AGY 1.5.25, pasting immediately at PTY readiness triggered `Timed out waiting for experiments to refresh` and dispatched the first turn without registered `mcp_bridge_*` tools, whereas waiting until `Experiments refreshed after login` registered client tools reliably.
- Invalid or missing credentials still reach `? for shortcuts` but never log `Experiments refreshed after login`, so waiting must stay bounded.

## Decision

- For cold launches and cold `--conversation` resumes that declare client tools (`toolNames.length > 0`), pass `--log-file <launch-scratch>/agy.log` (pre-created with mode `0600` inside the `0700` per-launch directory) instead of `/dev/null`; toolless launches keep `--log-file /dev/null`.
- Incrementally tail `agy.log` in bounded chunks (`TuiPty.readStartupLog`). Anchor `toolsDeadline = now + min(AGY_BRIDGE_TOOL_LIST_WAIT_MS, timeout)` (default 20 s) before the first log read; when startup logs record `Failed to poll ListExperiments` or `Starting experiment refresh after login`, keep `phase = "tools"` open until both the MCP `tools/list` control-socket flush and `Experiments refreshed after login` have been observed before `toolsDeadline`, followed by the 200 ms settle window measured from the latest readiness timestamp.
- Continue tailing `agy.log` across the settle window: if `Starting experiment refresh after login` appears during settle, re-enter `phase = "tools"` under the original `toolsDeadline`; if a subsequent MCP `tools/list` flush completes during settle, restart the 200 ms settle window from that newer readiness timestamp.
- If the wait expires or either readiness signal is recorded at or after `toolsDeadline`, fail with HTTP 502 `code: "tools_not_loaded"` without pasting the prompt and without auto-replaying a cold resume.
- Truncate `agy.log` to 0 bytes right before pasting the prompt and again before entering hot idle (`TuiPty.truncateStartupLog`), and delete the per-launch directory on process close or cold exit.
- In `Transcript`, classify `GENERIC` `status: "INVALID"` rows whose error matches `unknown tool: "<name>"` for a declared client tool as HTTP 502 `code: "tools_not_loaded"`; refuse to retain that poisoned native conversation for retry and do not auto-replay it on cold resume.

## Consequences

Cold launches and cold resumes wait until AGY's post-login experiment gate is open before submitting a tool-enabled prompt, eliminating the race where `tools/list` succeeded while AGY dispatched a toolless turn.

First cold turns with tools incur the actual AGY experiment-refresh latency (~3.5–4.5 s observed on AGY 1.5.25) instead of racing ahead of it; hot PTY continuations already have experiments loaded and incur no extra wait.

Because AGY 1.5.25 logs `HandleUserInput called with text: %q` to `--log-file`, truncating `agy.log` before paste and on hot idle keeps idle disk usage at 0 bytes and avoids unbounded unlinked-inode growth on long-lived hot PTYs. Revisit when AGY exposes a deterministic readiness signal or blocks turn dispatch on both MCP initialization and post-login experiment refresh.

Behavior is described in the [AGY plugin README](../../packages/agy-cli/README.en.md#concurrency-and-timeouts).

## Alternatives

- **Wait only on MCP `tools/list` flush + 200 ms settle (`0.1.108`)**: Rejected because serving `tools/list` on the bridge socket does not prove AGY opened its post-login experiment gate.
- **Force synchronous initialization via environment variables (`BlockOnMcpInit` / `enable-mcp-non-blocking-turn-load`)**: Rejected because inspection of the AGY 1.5.25 binary confirmed neither setting is exposed as an environment variable.
- **Stream `--log-file` through `/dev/fd/3` or a FIFO**: Rejected because Linux container testing confirmed `util-linux script` does not inherit extra file descriptors (`--log-file /dev/fd/3` wrote 0 bytes) and FIFO transport fails with `EAGAIN`/0 bytes without a persistent reader per process.
- **Poll a persisted state file in `HOME`**: Rejected because warm-home cold resume measurements showed no file under `HOME` updates when `Experiments refreshed after login` completes.
- **Unlink `agy.log` before paste while keeping the PTY alive for hot reuse**: Rejected because `/proc/<pid>/fdinfo` inspection confirmed AGY keeps its log file descriptors open (`flags: 0100001`) for process lifetime; unlinking would retain prior turns' logged prompts in an unlinked `/tmp` inode until exit, whereas `truncate(0)` reclaims allocated blocks immediately while keeping the file inside the `0700` launch directory that cleanup removes on close.
