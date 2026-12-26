import assert from "node:assert/strict"
import { once } from "node:events"
import { test } from "node:test"
import { baseBody, createBridgeKit, MESSAGES_URL, readSse, tick } from "./testkit.mjs"
import { callOnce, INVALID_GIF, request, waitAbort, withResult } from "./tui-fixtures.mjs"

test("client tool results resume only the original scoped TUI, and other requests replay their history", async t => {
  const kit = await createBridgeKit({
    runTui: async (_file, { mcp, signal }) => {
      const { result: { tools } } = await kit.control({ token: mcp.token, kind: "list" })
      const call = await Promise.race([
        kit.control({ token: mcp.token, kind: "call", name: tools[0].name, arguments: { path: "lemon.txt" } }),
        once(signal, "abort").then(() => null),
      ])
      return { text: call ? call.result.content[0].text : "ended" }
    },
  })
  t.after(() => kit.dispose())
  const initial = baseBody()
  const scope = { headers: { "X-Magpie-Session": "original" } }
  const reply = await readSse(await kit.request(initial, scope))
  assert.equal(reply.stopReason, "tool_use")
  const [call] = reply.content
  assert.equal(call.type, "tool_use")
  assert.equal(call.name, initial.tools[0].name)
  assert.deepEqual(call.input, { path: "lemon.txt" })
  const followUp = { ...initial, stream: false, messages: [...initial.messages, { role: "assistant", content: reply.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "lemon found" }] },
  ] }
  const viaRequest = (body, session) => kit.fetch(new Request(MESSAGES_URL, {
    method: "POST", headers: { "X-Magpie-Session": session }, body: JSON.stringify(body),
  }))
  // Another session's copy of the history runs in its own turn; the owner's turn keeps waiting.
  const foreign = await viaRequest(followUp, "another")
  assert.equal(foreign.status, 200)
  const replayed = await foreign.json()
  assert.equal(replayed.stop_reason, "tool_use")
  assert.notEqual(replayed.content.at(-1).id, call.id)
  assert.equal(kit.tuiRuns.length, 2)
  assert.match(kit.tuiRuns[1].prompt, /lemon found/)
  assert.equal(kit.tuiRuns[0].signal.aborted, false)
  const mixed = { ...followUp, messages: [...initial.messages,
    { role: "assistant", content: [{ ...call, id: "toolu_foreign" }] }, followUp.messages.at(-1),
  ] }
  assert.equal((await kit.request(mixed, scope)).status, 400)
  // Claude clients may normalize/default arguments while keeping our call ID.
  const normalized = structuredClone(followUp)
  normalized.messages.at(-2).content[0].input = { path: "lemon.txt", encoding: "utf8" }
  const finished = await viaRequest(normalized, "original")
  assert.equal(finished.status, 200)
  assert.deepEqual((await finished.json()).content, [{ type: "text", text: "lemon found" }])
  assert.equal(kit.tuiRuns.length, 2)
  // A result repeated after its turn finished is replayed, not refused.
  const repeated = await viaRequest(followUp, "original")
  assert.equal(repeated.status, 200)
  assert.equal(kit.tuiRuns.length, 3)
  assert.match(kit.tuiRuns[2].prompt, /lemon found/)
})

test("a turn whose client holds its tool call gives up its slot only under pressure, and the result replays", async t => {
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROCS: "1" }, runTui: (...args) => callOnce(kit)(...args) })
  t.after(() => kit.dispose())
  const initial = baseBody()
  const { content } = await readSse(await kit.request(initial))
  // A client that just received its call keeps the slot.
  assert.equal((await kit.request(request)).status, 503)
  assert.equal(kit.tuiRuns[0].signal.aborted, false)
  kit.advance(30_000)
  const other = await kit.request({ ...request, stream: false })
  assert.equal(other.status, 200)
  assert.deepEqual((await other.json()).content, [{ type: "text", text: "text-only turn" }])
  assert.equal(kit.tuiRuns[0].signal.aborted, true)
  const late = await kit.request(withResult(initial, content, "lemon found"))
  assert.equal(late.status, 200)
  assert.equal(kit.tuiRuns.length, 3)
  assert.match(kit.tuiRuns[2].prompt, /lemon found/)
})

test("a planner step's thinking and usage go out once even if it requests two tools", async t => {
  const kit = await createBridgeKit({
    runTui: async (_file, { mcp, observer }) => {
      const steps = (inputTokens, outputTokens, cacheReadTokens, count, toolCalls) =>
        observer.progress({ inputTokens, outputTokens, cacheReadTokens, steps: count, toolCalls })
      const read = path => kit.control({ token: mcp.token, kind: "call", name: mcp.tools[0].name, arguments: { path } })
      observer.phase("ready")
      const call = read("lemon.txt")
      // A fast cold call can beat the first USER_INPUT poll as well as the planner.
      setTimeout(() => {
        observer.phase("submitted")
        observer.toolOutput(1, { thinking: "compare the two files", text: "Reading both files." })
        steps(10, 3, 4, 1, 2)
      }, 30)
      await call
      await read("lime.txt")
      steps(25, 8, 9, 2, 2)
      return { text: "done", thinking: "second step", inputTokens: 25, outputTokens: 8, cacheReadTokens: 9 }
    },
  })
  t.after(() => kit.dispose())
  const initial = baseBody()
  const first = await readSse(await kit.request(initial))
  assert.equal(first.stopReason, "tool_use")
  assert.deepEqual(first.content.map(block => block.type), ["thinking", "text", "tool_use"])
  assert.equal(first.content[0].thinking, "compare the two files")
  assert.equal(first.content[1].text, "Reading both files.")
  assert.equal(first.content[2].input.path, "lemon.txt")
  assert.deepEqual(first.usage, { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 0 })
  const continued = withResult(initial, first.content, "lemon found")
  const second = await (await kit.request(continued)).json()
  assert.equal(second.stop_reason, "tool_use")
  assert.deepEqual(second.content.map(block => block.type), ["tool_use"])
  assert.equal(second.content[0].input.path, "lime.txt")
  assert.deepEqual(second.usage, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
  const last = await (await kit.request(withResult(continued, second.content, "lime found"))).json()
  assert.equal(last.stop_reason, "end_turn")
  assert.equal(last.content[0].thinking, "second step")
  assert.deepEqual(last.usage, { input_tokens: 15, output_tokens: 5, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 })
  assert.equal(kit.tuiRuns.length, 1)
})

test("invalid replay input leaves the live tool open, but a removed catalog starts a new TUI", async t => {
  const runs = []
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROCS: "1" },
    runTui: async (_file, { mcp, prompt, signal }) => {
      runs.push({ mcp, prompt, signal })
      if (!mcp) return { text: "no more tools" }
      const result = await Promise.race([
        kit.control({ token: mcp.token, kind: "call", name: mcp.tools[0].name, arguments: {} }),
        waitAbort(signal),
      ])
      assert.equal(result, null, "the old tool must not receive any result")
    },
  })
  t.after(() => kit.dispose())
  const initial = baseBody()
  const { content } = await readSse(await kit.request(initial))
  const followUp = value => ({ ...initial, stream: false, tool_choice: { type: "none" }, messages: [
    ...initial.messages, { role: "assistant", content }, { role: "user", content: [
      { type: "tool_result", tool_use_id: content[0].id, content: value },
    ] },
  ] })
  assert.equal((await kit.request(followUp([INVALID_GIF]))).status, 400)
  assert.equal(runs[0].signal.aborted, false)
  const reply = await kit.request(followUp("Already found: lemon."))
  assert.equal(reply.status, 200)
  assert.deepEqual((await reply.json()).content, [{ type: "text", text: "no more tools" }])
  assert.equal(runs.length, 2)
  assert.equal(runs[0].signal.aborted, true)
  assert.equal(runs[1].mcp, undefined)
  assert.match(runs[1].prompt, /Already found: lemon\./)
})

test("aborting the original Request after tool_use closes the tool and releases its slot", async t => {
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROCS: "1" },
    runTui: async (_file, { mcp, signal }) => {
      if (!mcp) return { text: "slot released" }
      const tool = kit.control({ token: mcp.token, kind: "call", name: mcp.tools[0].name, arguments: { path: "file.txt" } })
      if (!signal.aborted) await once(signal, "abort")
      return { text: "cancelled", tool }
    },
  })
  const controller = new AbortController()
  t.after(async () => { controller.abort(); await kit.dispose() })
  const pending = await readSse(await kit.fetch(new Request(MESSAGES_URL, {
    method: "POST", body: JSON.stringify(baseBody()), signal: controller.signal,
  })))
  assert.equal(pending.stopReason, "tool_use")
  assert.equal((await kit.request(request)).status, 503)
  const { signal, mcp } = kit.tuiRuns[0]
  const aborted = once(signal, "abort", { signal: AbortSignal.timeout(1000) })
  controller.abort()
  await aborted
  await tick()
  assert.equal((await kit.control({ token: mcp.token, kind: "list" })).error.code, -32603)
  assert.deepEqual((await readSse(await kit.request(request))).content, [{ type: "text", text: "slot released" }])
})
