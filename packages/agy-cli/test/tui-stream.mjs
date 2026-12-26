import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { Transcript, transcriptFile } from "../tui-transcript.mjs"
import { baseBody, createBridgeKit, readSse, tick } from "./testkit.mjs"
import { waitAbort } from "./tui-fixtures.mjs"

async function planner(t, generate, env) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "agy-stream-"))
  const file = transcriptFile(root, "00000000-0000-0000-0000-000000000001")
  await fs.mkdir(path.dirname(file), { recursive: true })
  const write = row => fs.appendFile(file, JSON.stringify({ status: "DONE", ...row }) + "\n")
  const kit = await createBridgeKit({ env, runTui: async (_, { observer, signal }) => {
    const log = new Transcript(root, "start", new Set(), observer)
    await write({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nstart\n</USER_REQUEST>", step_index: 4 })
    await log.read()
    observer.phase("submitted")
    const row = await generate((thinking, text) => log.sample(5, { thinking, text }), signal)
    await write({ type: "PLANNER_RESPONSE", source: "MODEL", step_index: 5, ...row })
    await log.read()
    return log.result()
  } })
  t.after(async () => { await kit.dispose(); await fs.rm(root, { recursive: true, force: true }) })
  return overrides => kit.request(baseBody({ tools: [], ...overrides }))
}

test("SSE retains observed order and completes each prefix once when the transcript catches up", async t => {
  const request = await planner(t, async emit => {
    emit("a", "")
    emit("ab", "Hello")
    emit("ab", "Hello")
    emit("ab", "edit")
    emit("abc", "Hello")
    return { thinking: "abcd", content: "Hello, 世界", input_tokens: 7, output_tokens: 3 }
  })
  const reply = await readSse(await request())
  assert.deepEqual(reply.content.map(b => b[b.type]), ["ab", "Hello", "cd", ", 世界"])
  assert.ok(reply.content.filter(b => b.type === "thinking").every(b => b.signature))
  assert.equal(reply.usage.input_tokens, 7)
  assert.equal(reply.usage.output_tokens, 3)
  assert.equal(reply.stopReason, "end_turn")
})

test("a conflicting final row fails an open stream without replaying or sending a successful stop", async t => {
  const request = await planner(t, async emit => {
    emit("", "prefix")
    return { content: "different" }
  })
  const response = await request()
  const events = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)))
  assert.deepEqual(events.map(e => e.type), ["message_start", "content_block_start", "content_block_delta", "error"])
  assert.equal(events[2].delta.text, "prefix")
})

test("hidden reasoning does not commit the HTTP status before a failure", async t => {
  for (const global of [true, false]) {
    const request = await planner(t, async emit => {
      emit("hidden", "")
      throw Object.assign(new Error("unavailable"), { statusCode: 503 })
    }, global ? { AGY_BRIDGE_THINKING: "0" } : {})
    const response = await request(global ? {} : { thinking: { type: "disabled" } })
    assert.equal(response.status, 503)
  }
})

test("cancelling a live response stops its native turn", { timeout: 5000 }, async t => {
  const ended = Promise.withResolvers()
  const request = await planner(t, async (emit, signal) => {
    emit("live", "")
    await waitAbort(signal)
    ended.resolve()
    throw Object.assign(new Error("cancelled"), { statusCode: 499 })
  })
  const response = await request()
  await response.body.cancel()
  await ended.promise
  await tick()
})
