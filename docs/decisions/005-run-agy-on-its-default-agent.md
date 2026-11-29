# ADR-005: Run every agy session on its default agent

Accepted 2026-11-29 for the local AGY plugin implementation.

## Context

The native TUI ran each turn with `--agent magpie-tui-bridge`, a private agent in the working directory (`.agents/agents/magpie-tui-bridge/agent.md`) with `tools: []`, `inheritMcp: true`, `inheritCustomizations: false` and `excludeDefaultComponents: true`, so the model saw only the client's MCP tools. The quota query ran `agy -p /usage` with `--agent magpie-usage` (`tools: []`, `mcpServers: []`).

From agy 1.5.17 a session on a custom agent counts about four times the quota of the same session on the default agent; Google confirmed this as intended (google-antigravity/antigravity-cli#1890). magpie-community/plugins moved its agy sessions to the default agent in #1683 and #1684.

The default agent offers all of agy's own tools, and no setting takes them away. The permission denies in `settings.json` still hold for local actions, but no permission covers subagents (`invoke_subagent`) or questions to the terminal user (`ask_question`). With agy 1.5.20 in a `--network none` container and a loopback model endpoint, on the default agent without a hook, `invoke_subagent` started a second conversation and `ask_question` held the terminal until the turn timed out.

agy runs the PreToolUse hooks of `.agents/hooks.json` before every tool call, with the call as JSON on stdin. In the same container:

- A `deny` decision fails the call before it runs. The transcript records a `GENERIC` row with status `ERROR` and an error starting `tool call denied by pre-tool hook: `, the model receives the refusal as the call's result, and the turn goes on to a normal reply.
- A call that fails agy's own argument check is recorded as a `GENERIC` row with status `INVALID` and an error starting `invalid arguments`.
- One planner step can carry a refused call and a client call together; the client's call runs and its result reaches the client.
- The default agent adds a required `toolSummary` argument to every declaration, MCP tools included. agy removes it before the call reaches the MCP server, so the client's `tool_use` input is unchanged.
- `AGENTS.md` in the working directory enters the system instruction, and `.agents/skills.json` with `exclude` keeps the bundled skills out of the prompt.
- `agy -p /usage` starts the MCP servers configured in its home on either agent, so dropping `--agent magpie-usage` changes nothing there.

## Decision

Every agy session the plugin starts runs on the default agent, without `--agent`, and no setting brings the custom agents back. `default-agent.mjs` writes the session's folder:

- `AGENTS.md`: the session's instructions. A bridge turn uses only the client's MCP tools, a text-only turn answers in text, and the quota query runs no prompt or tool.
- `.agents/skills.json`: excludes agy's bundled skills, a fixed list taken from agy 1.5.19 together with the directories under the home's `antigravity-cli/builtin/skills`.
- `.agents/hooks.json`: runs `tool-gate.mjs` before every call. It allows the client's bridge tools by exact name (`mcp_bridge_<name>`) and denies every other call; a text-only turn and the quota query allow none. On Windows the hook runs a generated `.agents/tool-gate.cmd`.

The permission denies in `settings.json` stay as a second layer.

The TUI transcript counts each call in a completed planner step that is not one of the client's tools, and accepts as many hook refusals and invalid-argument rows. Such a call that reaches the next planner step without being refused may have run, so the turn fails with HTTP 502 as an unapproved tool call did before. Every other error row still fails the turn.

`default-agent.mjs` and `tool-gate.mjs` are adapted from the agy-cli package of magpie-community/plugins at `d6656a0` (0.1.172), without its rename-on-change writes, its removal of older agent folders and its option to leave agy's tools allowed, which this plugin has no use for.

## Consequences

Sessions count the default agent's quota.

Every model request carries the declarations of agy's own tools, 15 in a text-only turn with agy 1.5.20, and every declaration carries `toolSummary`. Each request therefore has more fixed input than the private agent's list of client tools alone.

A model can spend a step on a refused call. The turn continues, and the refused call does not count as a client tool call.

Each tool call starts one process of the plugin's runtime for the hook, with a 10-second limit.

The guard relies on agy's hook contract and on the transcript rows of agy 1.5.20. If either changes, turns in which the model calls agy's own tools fail with HTTP 502 instead of running them.

The bridge still cannot hand an Orchestrator turn to Gemini 4 Hydrogen, because the hook refuses the subagent call that would do it.

Behavior is described in the [AGY plugin README](../../packages/agy-cli/README.en.md#native-tui).

## Alternatives

Keeping the custom agents gives the model only the client's tools, with no fixed overhead and no refused calls, at about four times the quota for every session. Revisit when agy bills a custom agent's session as it does the default agent's.

The default agent with permission denies alone leaves subagents and questions to the terminal user uncovered, which the measurements above show starting a second conversation and holding the turn.
