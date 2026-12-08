#!/usr/bin/env node
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const CONV_ID = "00000000-0000-0000-0000-000000000001"

if (process.argv.includes("--help")) process.exit(0)
if (process.argv.includes("models")) {
  process.stdout.write("chosen-model  Chosen Model\n")
  process.exit(0)
}

const { HOME, RECOVERY_TRACE } = process.env
const cli = path.join(HOME, ".gemini/antigravity-cli")
const mcpCfg = JSON.parse(fs.readFileSync(path.join(HOME, ".gemini/config/mcp_config.json"), "utf8")).mcpServers.bridge
const mcp = spawn(mcpCfg.command, mcpCfg.args, {
  env: { ...process.env, ...mcpCfg.env },
  stdio: ["pipe", "pipe", "ignore"],
})

let mcpBuf = ""
const waiters = new Map()
mcp.stdout.setEncoding("utf8").on("data", chunk => {
  mcpBuf += chunk
  for (;;) {
    const nl = mcpBuf.indexOf("\n")
    if (nl < 0) break
    const line = mcpBuf.slice(0, nl).trim()
    mcpBuf = mcpBuf.slice(nl + 1)
    if (!line) continue
    const msg = JSON.parse(line)
    const resolve = waiters.get(msg.id)
    if (resolve) {
      waiters.delete(msg.id)
      resolve(msg)
    }
  }
})

let nextId = 1
const rpc = (method, params) => new Promise(resolve => {
  const id = nextId++
  waiters.set(id, resolve)
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
})
const callTool = value => rpc("tools/call", { name: "echo", arguments: { value } })

const logDir = path.join(cli, `brain/${CONV_ID}/.system_generated/logs`)
const file = path.join(logDir, "transcript_full.jsonl")
const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })
const isResume = process.argv.includes("--conversation")
const record = entry => {
  const list = fs.existsSync(RECOVERY_TRACE) ? JSON.parse(fs.readFileSync(RECOVERY_TRACE, "utf8")) : []
  list.push(entry)
  fs.writeFileSync(RECOVERY_TRACE, JSON.stringify(list))
}

process.stdin.setRawMode(true)
await rpc("initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "fixture", version: "1" },
})
mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n")
await rpc("tools/list", {})

if (isResume) {
  // 1) Startup old call before PTY ready.
  record({ stage: "pre-ready", reply: await callTool("old-pre-ready") })
}

let input = ""
let attachHandled = false
let pasteHandled = false
process.stdin.setEncoding("utf8").on("data", async chunk => {
  input += chunk
  if (isResume && !attachHandled && input.includes("\x16")) {
    attachHandled = true
    input = input.replace("\x16", "")
    // 2) Old call after PTY ready while paste/image attachment is still running.
    record({ stage: "post-ready-pre-paste", reply: await callTool("old-post-ready-pre-paste") })
    process.stdout.write("▸ 📎 1 media attached (ctrl+o to expand)\r\n")
  }
  if (!pasteHandled && input.endsWith("\x1b[201~\r")) {
    pasteHandled = true
    const prompt = input.slice(input.indexOf("\x1b[200~") + 6, -7)
    fs.mkdirSync(logDir, { recursive: true })
    if (!isResume) {
      fs.appendFileSync(file, [
        row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
        row("PLANNER_RESPONSE", "DONE", {
          step_index: 1,
          source: "MODEL",
          input_tokens: 5,
          output_tokens: 2,
          cache_read_tokens: 1,
          tool_calls: [{ name: "mcp_bridge_echo" }],
        }),
      ].join("\n") + "\n")
      await callTool("turn1-call")
      return
    }
    // 3) Old call after Enter was pasted, before AGY writes USER_INPUT #2.
    record({ stage: "post-paste-pre-input", reply: await callTool("old-post-paste-pre-input") })
    // 4) Write USER_INPUT #2 + PLANNER_RESPONSE and immediately send the new turn's tool call
    //    (0 ms delay, well before the 75 ms transcript poll).
    fs.appendFileSync(file, [
      row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
      row("PLANNER_RESPONSE", "DONE", {
        step_index: 3,
        source: "MODEL",
        input_tokens: 7,
        output_tokens: 3,
        cache_read_tokens: 2,
        tool_calls: [{ name: "mcp_bridge_echo" }],
      }),
    ].join("\n") + "\n")
    const newReply = await callTool("new-turn-call")
    record({ stage: "post-input-immediate", reply: newReply })
    const text = newReply.result?.content?.[0]?.text ?? "missing"
    fs.appendFileSync(file, [
      row("GENERIC", "DONE", { step_index: 4, source: "MODEL" }),
      row("PLANNER_RESPONSE", "DONE", {
        step_index: 5,
        source: "MODEL",
        content: `recovered:${text}`,
        input_tokens: 3,
        output_tokens: 2,
        cache_read_tokens: 1,
      }),
    ].join("\n") + "\n")
  }
})

setInterval(() => {}, 1000)
process.stdout.write("\x1b[?2004h\x1b[90m? for shortcuts\x1b[m\r\n")
