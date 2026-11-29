import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { tokenFile } from "../account.mjs"
import { baseBody, createBridgeKit, readSse } from "./testkit.mjs"
import {
  answerKept,
  scopedPendingInit,
  scopedPendingRequest,
  waitAbort,
  withResult,
} from "./tui-fixtures.mjs"

const linux = { skip: process.platform !== "linux" }
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const RECOVERY_CLI = fileURLToPath(new URL("./fixtures/tui-recovery-cli.mjs", import.meta.url))

const withResultAndSteer = (initial, content, value, steer) => ({
  ...initial,
  stream: false,
  messages: [
    ...structuredClone(initial.messages),
    { role: "assistant", content: structuredClone(content) },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: content.at(-1).id, content: value },
      { type: "text", text: steer },
    ] },
  ],
})

test("recovery pending_result turns reject client tool calls until USER_INPUT is confirmed and accept fast post-submission calls via submissionCheck", async t => {
  const conversations = []
  const rejected = []
  let openedFirst = false
  let submitted = false
  let checks = 0
  const kit = await createBridgeKit({
    runTui: async (_file, args) => {
      const result = answerKept(kit, conversations, args)
      if (!openedFirst) {
        openedFirst = true
        args.observer.phase("ready")
        args.observer.phase("submitted")
        args.observer.progress({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 1, toolCalls: 1 })
        const call = kit.control({
          token: args.mcp.token,
          kind: "call",
          name: args.mcp.tools[0].name,
          arguments: { path: "lemon.txt" },
        })
        const outcome = await Promise.race([call, waitAbort(args.signal)])
        if (outcome !== null) return { ...result, text: outcome.result.content[0].text }
        throw Object.assign(new Error("turn cancelled"), { statusCode: 499, conversation: result.conversation })
      }

      // 1) Before PTY ready: rejected immediately.
      rejected.push(await kit.control({
        token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "old-pre-ready.txt" },
      }))

      // 2) After PTY ready, before paste finishes (submissionCheck not registered): still rejected.
      args.observer.phase("ready")
      rejected.push(await kit.control({
        token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "old-post-ready.txt" },
      }))

      // 3) After paste (submissionCheck registered), before USER_INPUT is recorded: still rejected.
      args.observer.submissionCheck(async () => {
        checks++
        if (!submitted) return false
        args.observer.phase("submitted")
        return true
      })
      rejected.push(await kit.control({
        token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "old-post-paste.txt" },
      }))

      // 4) USER_INPUT is now written on disk, before the poll has emitted phase("submitted").
      // The on-demand submissionCheck confirms it and exposes the genuinely new call.
      submitted = true
      const newCall = await kit.control({
        token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "new-turn.txt" },
      })
      args.observer.submissionCheck(null)
      return { ...result, text: `completed:${newCall.result.content[0].text}` }
    },
  })
  t.after(() => kit.dispose())

  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const first = await readSse(await kit.request(initial, init))
  assert.equal(first.stopReason, "tool_use")
  assert.equal(first.content.at(-1).input.path, "lemon.txt")

  const steered = withResultAndSteer(initial, first.content, "lemon found", "Read new-turn.txt instead.")
  const second = await (await kit.request(steered, init)).json()
  assert.equal(second.stop_reason, "tool_use")
  assert.equal(second.content.at(-1).input.path, "new-turn.txt")
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume?.recovery, "pending_result")
  assert.equal(rejected.length, 3)
  assert.deepEqual(rejected.map(item => item?.error?.code), [-32603, -32603, -32603])
  assert.equal(checks, 2)

  const done = await (await kit.request(withResult(steered, second.content, "new content"), init)).json()
  assert.equal(done.stop_reason, "end_turn")
  assert.deepEqual(done.content, [{ type: "text", text: "completed:new content" }])
})

test("recovery retry turns reject post-ready pre-submission calls and handle failing submissionCheck", async t => {
  const conversations = []
  const rejected = []
  let attempts = 0
  const kit = await createBridgeKit({
    runTui: async (_file, args) => {
      const result = answerKept(kit, conversations, args)
      if (++attempts === 1) {
        args.observer.phase("ready")
        args.observer.phase("submitted")
        throw Object.assign(new Error("native failure"), { statusCode: 502, conversation: result.conversation })
      }
      args.observer.phase("ready")
      rejected.push(await kit.control({
        token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "old-after-ready.txt" },
      }))
      args.observer.submissionCheck(async () => { throw new Error("transcript read error") })
      rejected.push(await kit.control({
        token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "old-on-error.txt" },
      }))
      args.observer.submissionCheck(async () => false)
      rejected.push(await kit.control({
        token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "old-unconfirmed.txt" },
      }))
      args.observer.phase("submitted")
      args.observer.submissionCheck(null)
      return { ...result, text: "retry recovered" }
    },
  })
  t.after(() => kit.dispose())

  const body = { ...baseBody(), stream: false }
  assert.equal((await kit.request(body)).status, 502)
  const retry = await kit.request(body)
  assert.equal(retry.status, 200)
  assert.deepEqual((await retry.json()).content, [{ type: "text", text: "retry recovered" }])
  assert.equal(kit.tuiRuns[1].resume?.recovery, "retry")
  assert.deepEqual(rejected.map(item => item?.error?.code), [-32603, -32603, -32603])
})

test("real PTY recovery turn rejects pre-ready, post-ready/pre-paste, and post-paste/pre-USER_INPUT MCP calls, then exposes an immediate post-USER_INPUT call", linux, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-recovery-e2e-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const credential = tokenFile(dir)
  await fs.mkdir(path.dirname(credential), { recursive: true })
  await fs.writeFile(credential, "native token fixture")

  const traceFile = path.join(dir, "mcp-trace.json")
  const fakeAgy = path.join(dir, "fake-agy")
  const fake = (await fs.readFile(RECOVERY_CLI, "utf8")).replace(/\r\n/g, "\n")
  await fs.writeFile(fakeAgy, fake, { mode: 0o700 })

  const fixtureEnv = {
    HOME: dir,
    TMPDIR: dir,
    XDG_STATE_HOME: path.join(dir, "state"),
    AGY_PATH: fakeAgy,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_TURN_TIMEOUT_MS: "15000",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    RECOVERY_TRACE: traceFile,
  }
  const previous = Object.fromEntries(Object.keys(fixtureEnv).map(key => [key, process.env[key]]))
  Object.assign(process.env, fixtureEnv)
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  const { AntigravityBridgePlugin } = await import("../index.mjs")
  const auth = await (await AntigravityBridgePlugin()).auth.loader()
  const headers = {
    "X-Magpie-Session": "recovery-e2e",
    "X-Magpie-Work-Dir": "/workspace/project",
  }
  const post = body => auth.fetch("agy://local/v1/messages", { method: "POST", headers, body: JSON.stringify(body) })
  const tool = {
    name: "echo",
    description: "Echo a value",
    input_schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
  }
  const initial = {
    model: "chosen-model",
    stream: false,
    max_tokens: 256,
    tools: [tool],
    messages: [{ role: "user", content: "Run echo on turn 1." }],
  }

  const firstRes = await post(initial)
  assert.equal(firstRes.status, 200)
  const first = await firstRes.json()
  assert.equal(first.stop_reason, "tool_use")
  assert.deepEqual(first.content.at(-1).input, { value: "turn1-call" })

  // Steer with an image attachment so paste blocks on \x16 before sending \r,
  // deterministically exercising the post-ready / pre-paste window.
  const steered = {
    ...initial,
    messages: [
      ...initial.messages,
      { role: "assistant", content: first.content },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: first.content.at(-1).id, content: "turn1-result" },
        { type: "text", text: "Continue with the attached image." },
        { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_1X1 } },
      ] },
    ],
  }
  const secondRes = await post(steered)
  assert.equal(secondRes.status, 200)
  const second = await secondRes.json()
  assert.equal(second.stop_reason, "tool_use")
  assert.deepEqual(second.content.at(-1).input, { value: "new-turn-call" })

  const finalRes = await post({
    ...steered,
    messages: [
      ...steered.messages,
      { role: "assistant", content: second.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: second.content.at(-1).id, content: "new-turn-result" }] },
    ],
  })
  assert.equal(finalRes.status, 200)
  const finalBody = await finalRes.json()
  assert.equal(finalBody.stop_reason, "end_turn")
  assert.equal(finalBody.content.find(block => block.type === "text")?.text, "recovered:new-turn-result")

  const trace = JSON.parse(await fs.readFile(traceFile, "utf8"))
  assert.deepEqual(trace.map(entry => entry.stage), [
    "pre-ready",
    "post-ready-pre-paste",
    "post-paste-pre-input",
    "post-input-immediate",
  ])
  assert.equal(trace[0].reply.error?.code, -32603)
  assert.equal(trace[1].reply.error?.code, -32603)
  assert.equal(trace[2].reply.error?.code, -32603)
  assert.equal(trace[3].reply.error, undefined)
  assert.equal(trace[3].reply.result?.content?.[0]?.text, "new-turn-result")
})
