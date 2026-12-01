# ADR-008: Default TUI sessions to custom agent `main` with default-agent fallback

Accepted 2026-12-01 for the local AGY plugin implementation. This supersedes [ADR-005](005-run-agy-on-its-default-agent.md) for TUI sessions while keeping its default-agent guard as a runtime fallback and for `/usage`.

## Context

[ADR-005](005-run-agy-on-its-default-agent.md) moved TUI turns from a private custom agent to agy's default agent because agy 1.5.17 began counting roughly four times the quota for custom-agent sessions (`google-antigravity/antigravity-cli#1890`). That decision carried an explicit revisit trigger: revisit when agy bills a custom agent's session as it does the default agent's.

On 2026-11-30 (`2026-11-30T06:00Z`), maintainer `yaoshengzhe` reported on `google-antigravity/antigravity-cli#1890` that Google reverted the 4x custom-agent quota billing server-side with no client update required.

Measured on agy 1.5.21 (`gemini-4-hydrogen-low`, prompt `"Reply with only OK."`):

- Default agent: `10,069` input tokens, carrying agy's built-in tool declarations and system components.
- Custom `--agent main` (`tools: []`, `excludeDefaultComponents: true`, text-only): `413` input tokens (~24x less fixed input).
- Custom `--agent main` with a bridged MCP tool: `1,607` input tokens, `130` output tokens, and the client's MCP call reached the bridge cleanly.
- `agy agent` lists no built-in agent named `main`.

Google's Antigravity Additional Terms clause 6 permits wrapping the harness with a third-party UI, headless CLI use and custom agents while keeping the official runtime and OAuth boundary intact.

## Decision

TUI sessions default to a private custom agent named `main`, written into each session workspace at `.agents/agents/main/agent.md` with `mainAgent: true`, `subagent: false`, `tools: []`, `inheritMcp: true`, `inheritCustomizations: false` and `excludeDefaultComponents: true`, and launched with `--agent main`.

The plugin exposes a boolean Magpie provider option `custom_agent` (`default: true`, `placement: "top"`, displayed under accounts and above Routing). Each request reads `magpie.option("agy-cli", "custom_agent")` (falling back to plugin options, then `true`). Turning it off immediately falls back to agy's default agent (`--agent` omitted) using ADR-005's `AGENTS.md`, `.agents/skills.json` and `tool-gate.mjs` PreToolUse hook, without a restart or plugin release.

`conversationKey` (`request-identity.mjs`) and `TuiTurn.acceptResult` (`tui-turn.mjs`) include `selection.agent ?? null`, so kept conversations and pending tool handoffs never resume across an agent-mode switch. `setupWorkspace` (`tui-workspace.mjs`) clears the opposite mode's files (`AGENTS.md`, `.agents/skills.json`, `.agents/hooks.json`, `.agents/tool-gate.cmd` versus `.agents/agents/`) so workspace reuse cannot leak stale rules or hooks.

`/usage` continues to run on the default agent unchanged, and `settings.json` permission denies plus the transcript's unapproved-tool check stay active in both modes.

## Consequences

Default TUI sessions shed agy's built-in tool declarations and default system components, avoid wasted model steps on refused built-in tool calls, and avoid spawning a PreToolUse hook subprocess per tool call.

If upstream custom-agent billing or discovery regresses again, users can switch back to the default agent in Magpie's provider panel immediately without waiting for a release.

Flipping `custom_agent` starts a fresh native conversation for subsequent requests rather than resuming a kept conversation created in the other mode.

`packages/agy-cli` maintains both `writeCustomAgentFiles` in `tui-workspace.mjs` and `writeDefaultAgentFiles` in `default-agent.mjs` (already required by `/usage`).

Behavior is described in the [AGY plugin README](../../packages/agy-cli/README.en.md#native-tui).

## Alternatives

Staying on the default agent only (ADR-005) avoids the custom-agent writer and provider switch, at the cost of ~9.6k fixed input tokens of built-in tool declarations, refused built-in tool calls and per-call hook spawns on every turn now that the 4x billing penalty has been reverted.

Dropping the default-agent fallback and `custom_agent` switch slightly shrinks `tui-workspace.mjs`, but leaves users without a runtime escape hatch if upstream reintroduces custom-agent billing differences or changes `.agents/agents/<name>/agent.md` discovery before a plugin update ships; `default-agent.mjs` is still needed for `/usage` regardless. Revisit when agy exposes a stable non-agent flag to strip built-in tools or when the default-agent fallback is no longer needed.
