// Every agy session runs on agy's default agent (default-agent.mjs): a custom
// agent's session costs about four times the quota from agy 1.5.17
// (google-antigravity/antigravity-cli#1890). Its instructions are AGENTS.md,
// and tool-gate.mjs, run by agy as a PreToolUse hook, denies every tool but
// the ones named.
//
// bun test ./default-agent.mjs

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { TOOL_GATE_PATH, toolGateCommand, writeDefaultAgentFiles } from "../default-agent.mjs"

// as agy runs it: the call on stdin, the decision on stdout
function gate(allowed, input) {
  const result = spawnSync(process.execPath, [TOOL_GATE_PATH, ...allowed], { input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}
const call = (name) => ({ hookEventName: "PreToolUse", toolCall: { name, args: {} } })

function folder(t, prefix = "agy-default-agent-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test("the gate lets the named tools through and a prefix's, and denies every other", () => {
  const allowed = ["mcp_bridge_*", "mcp_other_echo"]
  assert.deepEqual(gate(allowed, call("mcp_bridge_echo")), { decision: "allow" })
  assert.deepEqual(gate(allowed, call("mcp_other_echo")), { decision: "allow" })
  for (const name of ["run_command", "invoke_subagent", "ask_question", "mcp_other_echo_2", "mcp_other_tool"]) {
    const said = gate(allowed, call(name))
    assert.equal(said.decision, "deny", name)
    assert.match(said.reason, new RegExp(`^${name} is turned off in this session`))
  }
})

test("the gate denies a call it can't read, and every call when it names no tool", () => {
  assert.equal(gate(["mcp_bridge_*"], "not json").decision, "deny")
  assert.equal(gate(["mcp_bridge_*"], { toolCall: {} }).decision, "deny")
  assert.equal(gate([], call("mcp_bridge_echo")).decision, "deny")
})

test("the hook command runs the gate through sh as it is written", { skip: process.platform === "win32" }, () => {
  const command = toolGateCommand(["mcp_bridge_echo", "it's"], { execPath: process.execPath })
  assert.equal(command, [process.execPath, TOOL_GATE_PATH, "mcp_bridge_echo", "it's"].map((v) => `'${v.replace(/'/g, `'\\''`)}'`).join(" "))
  const result = spawnSync("sh", ["-c", command], { input: JSON.stringify(call("mcp_bridge_echo")), encoding: "utf8" })
  assert.deepEqual(JSON.parse(result.stdout), { decision: "allow" })
})

test("Windows hooks run one quoted batch path and the script quotes its own arguments", async t => {
  const dir = folder(t, "agy default agent ")
  const options = { execPath: "C:\\Program Files\\n%^&!\\node.exe", gate: "C:\\p\\tool-gate.mjs", platform: "win32" }
  const files = { instructions: "Use the tool gate.", allowed: ["a%PATH%^&!()|<>", "mcp_bridge_echo", "trailing\\"] }
  assert.deepEqual(await writeDefaultAgentFiles(dir, files, options), {})
  const wrapper = path.join(dir, ".agents", "tool-gate.cmd")
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, ".agents", "hooks.json"), "utf8"))
  assert.equal(hooks["magpie-tool-gate"].PreToolUse[0].hooks[0].command, `"${wrapper}"`)
  assert.equal(fs.readFileSync(wrapper, "utf8"), [
    "@echo off", "setlocal DisableDelayedExpansion",
    '"C:\\Program Files\\n%%^&!\\node.exe" "C:\\p\\tool-gate.mjs" "a%%PATH%%^&!()|<>" "mcp_bridge_echo" "trailing\\\\"', "",
  ].join("\r\n"))
  for (const invalid of ['"', "\r", "\n", "\0", "中文"]) {
    await assert.rejects(writeDefaultAgentFiles(dir, { ...files, allowed: [invalid] }, options), /invalid Windows hook argument/)
  }
  for (const invalid of ['"', "%", "^", "&", "!", "\n"]) {
    assert.throws(() => toolGateCommand([], { ...options, wrapper: `C:\\unsafe${invalid} path\\tool-gate.cmd` }), /invalid Windows hook wrapper path/)
  }
})

test("Windows paths outside ASCII reach the batch file through the environment agy runs it with", async t => {
  const dir = folder(t)
  const options = { execPath: "C:\\运行\\node.exe", gate: "C:\\插件\\tool-gate.mjs", platform: "win32" }
  const env = await writeDefaultAgentFiles(dir, { instructions: "Use the tool gate.", allowed: [] }, options)
  assert.deepEqual(env, { MAGPIE_AGY_HOOK_RUNTIME: options.execPath, MAGPIE_AGY_HOOK_GATE: options.gate })
  assert.equal(fs.readFileSync(path.join(dir, ".agents", "tool-gate.cmd"), "utf8"),
    '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"%MAGPIE_AGY_HOOK_RUNTIME%" "%MAGPIE_AGY_HOOK_GATE%"\r\n')
})

test("builtin skill directories extend the fallback list without duplicates", async t => {
  const dir = folder(t)
  const config = { instructions: "Use the tool gate.", allowed: [], geminiDir: path.join(dir, "gemini") }
  const exclusions = () => JSON.parse(fs.readFileSync(path.join(dir, ".agents", "skills.json"), "utf8")).exclude
  await writeDefaultAgentFiles(dir, config)
  const fallback = exclusions()
  const skills = path.join(config.geminiDir, "antigravity-cli", "builtin", "skills")
  fs.mkdirSync(path.join(skills, "run-workflow"), { recursive: true })
  fs.mkdirSync(path.join(skills, "new-in-1-5-21"))
  fs.writeFileSync(path.join(skills, "not-a-directory"), "skip")
  await writeDefaultAgentFiles(dir, config)
  assert.deepEqual(exclusions(), [...fallback, "new-in-1-5-21"])
})

test("a folder gets AGENTS.md, the skill exclusions and the hook", async t => {
  const dir = folder(t)
  await writeDefaultAgentFiles(dir, { instructions: "Use only the provided tools.", allowed: ["mcp_bridge_echo"] })
  assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "Use only the provided tools.\n")
  const { exclude } = JSON.parse(fs.readFileSync(path.join(dir, ".agents", "skills.json"), "utf8"))
  for (const name of ["agy-customizations", "antigravity-guide", "antigravity_guide", "run-workflow", "swarm", "native_swarm"]) {
    assert.ok(exclude.includes(name), name)
  }
  assert.ok(exclude.every((name) => /^[a-z0-9_-]+$/.test(name)), "exclude individual names so other skills still load")
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, ".agents", "hooks.json"), "utf8"))
  const pre = hooks["magpie-tool-gate"].PreToolUse[0]
  assert.equal(pre.matcher, "*")
  assert.equal(pre.hooks[0].type, "command")
  const wrapper = path.join(dir, ".agents", "tool-gate.cmd")
  assert.equal(pre.hooks[0].command, toolGateCommand(["mcp_bridge_echo"], { wrapper }))
  assert.equal(fs.existsSync(wrapper), process.platform === "win32")
})
