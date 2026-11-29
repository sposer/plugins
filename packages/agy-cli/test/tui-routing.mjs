import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { baseBody, createBridgeKit, MESSAGES_URL, readSse, tick } from "./testkit.mjs"

const request = baseBody({ tools: [], messages: [
  { role: "user", content: "The test word is lemon." },
  { role: "assistant", content: "Noted." },
  { role: "user", content: "What is the test word?" },
] })

test("TUI sends text history and returns the native result to JSON and SSE clients", async t => {
  const prompts = []
  const kit = await createBridgeKit({
    runTui: async (_file, { prompt }) => {
      prompts.push(prompt)
      return { text: "lemon", inputTokens: 9, outputTokens: 2, cacheReadTokens: 7 }
    },
  })
  t.after(() => kit.dispose())
  const json = await kit.request({ ...request, stream: false })
  assert.equal(json.status, 200)
  const reply = await json.json()
  assert.deepEqual(reply.content, [{ type: "text", text: "lemon" }])
  assert.equal(reply.usage.cache_read_input_tokens, 7)
  const sse = await readSse(await kit.request(request))
  assert.deepEqual(sse.content, reply.content)
  assert.equal(sse.stopReason, "end_turn")
  assert.equal(sse.usage.output_tokens, 2)
  assert.equal(prompts.length, 2)
  assert.ok(prompts.every(prompt => prompt.includes("The test word is lemon.") &&
    prompt.includes("What is the test word?")))
})

test("control characters in the client history reach the native editor as visible text", async t => {
  const prompts = []
  const kit = await createBridgeKit({ runTui: async (_file, { prompt }) => { prompts.push(prompt); return { text: "red" } } })
  t.after(() => kit.dispose())
  const response = await kit.request({ ...request, stream: false, messages: [
    ...request.messages.slice(0, -1), { role: "user", content: "Which colour is \x1b[31mthis\x1b[0m?\x07\x7f" },
  ] })
  assert.equal(response.status, 200)
  assert.match(prompts[0], /Which colour is ␛\[31mthis␛\[0m\?␇␡/)
  assert.doesNotMatch(prompts[0], /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/)
})

test("an oversized history preloads bounded text-only batches into the conversation that answers the client", async t => {
  const conversations = []
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROMPT_BYTES: "4096" },
    runTui: (_file, args) => ({ ...answerKept(kit, conversations, args),
      text: args.mcp ? "lemon" : "preload reply", inputTokens: 7, outputTokens: 2 }) })
  t.after(() => kit.dispose())
  const reply = await kit.request({ ...baseBody(), stream: false, messages: [
    { role: "user", content: `The test word is lemon. ${"filler ".repeat(1000)}` }, ...request.messages.slice(1),
  ] })
  assert.equal(reply.status, 200)
  const runs = kit.tuiRuns
  assert.ok(runs.length > 1)
  assert.ok(runs.every(run => Buffer.byteLength(run.prompt) <= 4096))
  assert.ok(runs.slice(0, -1).every(run => !run.mcp))
  assert.ok(runs.at(-1).mcp)
  assert.equal(runs[0].resume, undefined)
  assert.ok(runs.slice(1).every(run => run.resume.id === conversations[0].id))
  const message = await reply.json()
  assert.deepEqual(message.content, [{ type: "text", text: "lemon" }])
  assert.equal(message.usage.input_tokens, runs.length * 7)
  assert.equal(message.usage.output_tokens, runs.length * 2)
})

test("retrying a failure in a recorded history batch sends only the remaining batches", async t => {
  const conversations = []
  let attempts = 0
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROMPT_BYTES: "4096" },
    runTui: (_file, args) => {
      const result = answerKept(kit, conversations, args)
      if (++attempts === 2) throw Object.assign(new Error("native failure"), { statusCode: 500, conversation: result.conversation })
      return result
    } })
  t.after(() => kit.dispose())
  const body = { ...baseBody(), stream: false, messages: [
    { role: "user", content: `Earlier history. ${"filler ".repeat(1900)}` }, ...request.messages.slice(1),
  ] }
  assert.equal((await kit.request(body)).status, 500)
  assert.equal(kit.tuiRuns.length, 2)
  assert.ok(fs.existsSync(conversations[0].directory))
  assert.equal((await kit.request(body)).status, 200)
  assert.equal(kit.tuiRuns[2].resume.id, conversations[0].id)
  assert.equal(kit.tuiRuns[2].resume.inputs, 2)
  assert.ok(kit.tuiRuns.slice(2).every(run => !kit.tuiRuns.slice(0, 2).some(loaded => loaded.prompt === run.prompt)))
  assert.ok(kit.tuiRuns.at(-1).mcp)
})

// Answers as runTui does when the bridge keeps conversations: in a new one,
// or in the resumed one with one more request.
function answerKept(kit, conversations, { keep, resume }) {
  if (!keep) return { text: "lemon" }
  const conversation = resume ? { ...resume, inputs: resume.inputs + 1 }
    : { directory: fs.mkdtempSync(path.join(kit.tmp, "conversation-")), id: randomUUID(), inputs: 1 }
  conversations.push(conversation)
  return { text: "lemon", conversation }
}

const after = (body, reply, text) => ({ ...body, messages: [...body.messages,
  { role: "assistant", content: reply.content }, { role: "user", content: text },
] })

async function removed(directory) {
  for (let i = 0; i < 100 && fs.existsSync(directory); i++) await delay(10)
  return !fs.existsSync(directory)
}

test("the next request after a completed turn resumes its native conversation with only the new messages", async t => {
  const conversations = []
  const kit = await createBridgeKit({ runTui: (_file, args) => answerKept(kit, conversations, args) })
  t.after(() => kit.dispose())
  const opening = { ...request, stream: false, system: "Answer in one word." }
  const first = await (await kit.request(opening)).json()
  const next = after(opening, first, "Spell it backwards.")
  // An edited history is another conversation: it replays in full and leaves the kept one.
  const edited = structuredClone(next)
  edited.messages[0].content = "The test word is lime."
  assert.equal((await kit.request(edited)).status, 200)
  assert.equal(kit.tuiRuns[1].resume, undefined)
  assert.match(kit.tuiRuns[1].prompt, /The test word is lime\./)
  const second = await (await kit.request(next)).json()
  assert.deepEqual(second.content, [{ type: "text", text: "lemon" }])
  assert.equal(kit.tuiRuns[2].resume, conversations[0])
  // The native conversation already holds the instructions and the earlier messages.
  assert.match(kit.tuiRuns[2].prompt, /Spell it backwards\./)
  assert.doesNotMatch(kit.tuiRuns[2].prompt, /test word|one word/)
  await kit.request(after(next, second, "And forwards?"))
  assert.equal(kit.tuiRuns[3].resume.directory, conversations[0].directory)
  assert.equal(kit.tuiRuns[3].resume.inputs, 2)
  assert.ok(kit.tuiRuns.every(run => run.keep))
})

test("a kept conversation that fails before taking the prompt is replayed once, and one that took it is not", async t => {
  const conversations = []
  let failure
  const kit = await createBridgeKit({ runTui: async (_file, args) => {
    if (!args.resume || !failure) return answerKept(kit, conversations, args)
    if (failure === "submitted") args.observer.phase("submitted")
    throw Object.assign(new Error("native failure fixture"), { statusCode: failure === "submitted" ? 504 : 502 })
  } })
  t.after(() => kit.dispose())
  const opening = { ...request, stream: false }
  const first = await (await kit.request(opening)).json()
  failure = "launch"
  const next = after(opening, first, "Spell it backwards.")
  const replayed = await kit.request(next)
  assert.equal(replayed.status, 200)
  assert.equal(kit.tuiRuns.length, 3)
  assert.equal(kit.tuiRuns[1].resume, conversations[0])
  assert.equal(kit.tuiRuns[2].resume, undefined)
  assert.match(kit.tuiRuns[2].prompt, /The test word is lemon\.[\s\S]*Spell it backwards\./)
  // Model steps may already have run once AGY recorded the prompt.
  failure = "submitted"
  const failed = await kit.request(after(next, await replayed.json(), "And forwards?"))
  assert.equal(failed.status, 504)
  assert.equal(kit.tuiRuns.length, 4)
  assert.equal(kit.tuiRuns[3].resume, conversations[1])
})

test("a retry resumes the submitted native conversation rather than replaying the failed request", async t => {
  const conversations = []
  let first = true
  const kit = await createBridgeKit({ runTui: async (_file, options) => {
    const reply = answerKept(kit, conversations, options)
    options.observer.phase("submitted")
    if (first) {
      first = false
      throw Object.assign(new Error("native failure"), { statusCode: 502, conversation: reply.conversation })
    }
    return reply
  } })
  t.after(() => kit.dispose())
  const body = { ...request, stream: false }
  assert.equal((await kit.request(body)).status, 502)
  assert.ok(fs.existsSync(conversations[0].directory))
  assert.equal((await kit.request(body)).status, 200)
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume.id, conversations[0].id)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, /What is the test word\?|<conversation_history>/)
})

test("kept conversations past AGY_BRIDGE_MAX_CONVERSATIONS go least recently used first, and 0 keeps none", async t => {
  const conversations = []
  let failed = false
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_CONVERSATIONS: "2" },
    runTui: async (_file, args) => {
      const result = answerKept(kit, conversations, args)
      if (!failed && args.prompt.includes("The test word is lime.")) {
        failed = true
        args.observer.phase("submitted")
        throw Object.assign(new Error("native failure"), { statusCode: 502, conversation: result.conversation })
      }
      return result
    } })
  t.after(() => kit.dispose())
  const opening = word => ({ ...request, stream: false, messages: [{ role: "user", content: `The test word is ${word}.` }] })
  const turn = async body => ({ body, reply: await (await kit.request(body)).json() })
  const lemon = await turn(opening("lemon"))
  const lime = opening("lime")
  assert.equal((await kit.request(lime)).status, 502)
  assert.ok(fs.existsSync(conversations[1].directory))
  // Successes and failures have one budget. Using lemon again evicts lime first.
  const lemonNext = await turn(after(lemon.body, lemon.reply, "Again?"))
  await turn(opening("melon"))
  assert.ok(await removed(conversations[1].directory))
  assert.ok(fs.existsSync(conversations[0].directory))
  await turn(after(lemonNext.body, lemonNext.reply, "Once more?"))
  assert.equal((await kit.request(lime)).status, 200)
  assert.deepEqual(kit.tuiRuns.map(run => run.resume?.directory), [undefined, undefined,
    conversations[0].directory, undefined, conversations[0].directory, undefined])

  const off = await createBridgeKit({ env: { AGY_BRIDGE_MAX_CONVERSATIONS: "0" },
    runTui: (_file, args) => answerKept(off, [], args) })
  t.after(() => off.dispose())
  const reply = await (await off.request(opening("lemon"))).json()
  await off.request(after(opening("lemon"), reply, "Again?"))
  assert.deepEqual(off.tuiRuns.map(run => [run.keep, run.resume]), [[false, undefined], [false, undefined]])
})

test("the cached native catalog selects exact model IDs in the PTY command", async t => {
  const launches = []
  const kit = await createBridgeKit({ onTuiLaunch: args => launches.push(args) })
  t.after(() => kit.dispose())
  const models = [
    { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)", effort: "medium" },
    { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)", effort: "high" },
    { id: "gemini-4-argon-max", name: "Gemini 4 Argon (Max)", effort: "max" },
    { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)", effort: "medium" },
    { id: "gemini-4-carbon-xhigh", name: "Gemini 4 Carbon (Extra High)", effort: "xhigh" },
    { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)", effort: "medium" },
  ]
  const dir = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ version: 1, byAgy: {
    [kit.agyPath]: { at: Date.UTC(2026, 10, 4, 12), list: models },
  } }))

  for (const [model, effort, selected, flag, picked, thinking] of [
    ["agy-cli/gemini-4-argon[1m]", "medium", "gemini-4-argon-medium"],
    ["gemini-4-argon", undefined, "gemini-4-argon-high"],
    ["gemini-4-argon", "low", "gemini-4-argon-medium"],
    ["gemini-4-argon", "xhigh", "gemini-4-argon-max"],
    ["gemini-4-carbon", undefined, "gemini-4-carbon-xhigh"],
    ["gpt-oss-120b", "high", "gpt-oss-120b-medium"],
    ["gemini-4-argon-medium", "high", "gemini-4-argon-medium", undefined, "xhigh"],
    ["native-unlisted", "high", "native-unlisted", "high"],
    ["gemini-4-argon", undefined, "gemini-4-argon-max", undefined, "xhigh", { type: "enabled", budget_tokens: 7168 }],
    ["native-unlisted", undefined, "native-unlisted", "xhigh", "xhigh"],
    ["native-unlisted", "high", "native-unlisted", "high", "unknown"],
    ["gemini-4-argon", undefined, "gemini-4-argon-high", undefined, "xhigh", { type: "disabled" }],
  ]) {
    const label = `${model} with body ${effort ?? thinking?.type ?? "default"} and header ${picked ?? "absent"}`
    const previous = launches.length
    await kit.request({ ...request, model, reasoning_effort: effort, thinking },
      picked ? { headers: { "X-Magpie-Effort": picked } } : undefined)
    assert.equal(launches.length, previous + 1, label)
    const args = launches.at(-1)
    const command = args[args.indexOf("-c") + 1]
    // Read only the model-selection flags; shell quoting and unrelated flags are not the contract.
    const flags = [...command.matchAll(/(?:^|\s)['"]?(--(?:model|effort))(?=['"\s=]|$)['"]?(?:(?:\s+|=)['"]?([^\s'"]+))?/g)]
      .map(([, name, value]) => [name, value]).sort()
    const expected = [["--model", selected]]
    if (flag) expected.unshift(["--effort", flag])
    assert.deepEqual(flags, expected, label)
  }
  assert.deepEqual(kit.helpSpawns, [])
  assert.deepEqual(kit.modelsSpawns, [])
})

// Calls the first bridge tool and returns its result, or ends quietly once the turn is aborted.
const callOnce = kit => async (_file, { mcp, signal }) => {
  if (!mcp) return { text: "text-only turn" }
  const call = await Promise.race([
    kit.control({ token: mcp.token, kind: "call", name: mcp.tools[0].name, arguments: { path: "lemon.txt" } }),
    once(signal, "abort").then(() => null),
  ])
  if (!call) throw Object.assign(new Error("turn cancelled"), { statusCode: 499 })
  return { text: call.result.content[0].text }
}

const withResult = (initial, content, value) => ({ ...initial, stream: false, messages: [...initial.messages,
  { role: "assistant", content }, { role: "user", content: [{ type: "tool_result", tool_use_id: content.at(-1).id, content: value }] },
] })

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

test("a late tool result continues the retained conversation without repeating the dead MCP call", async t => {
  const conversations = []
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_TOOL_TIMEOUT_MS: "20" }, runTui: async (_file, args) => {
    const result = answerKept(kit, conversations, args)
    args.observer.phase("ready")
    args.observer.phase("submitted")
    if (!args.resume) {
      const aborted = once(args.signal, "abort")
      void kit.control({ token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: {} })
      await aborted
      throw Object.assign(new Error("turn cancelled"), { statusCode: 499, conversation: result.conversation })
    }
    return result
  } })
  t.after(() => kit.dispose())
  const initial = baseBody()
  const { content } = await readSse(await kit.request(initial))
  const { signal, mcp } = kit.tuiRuns[0]
  if (!signal.aborted) await once(signal, "abort", { signal: AbortSignal.timeout(1000) })
  await tick()
  assert.equal((await kit.control({ token: mcp.token, kind: "list" })).error.code, -32603)
  const body = withResult(initial, content, "lemon found")
  body.messages.at(-2).content.at(-1).input = { clientDefault: true }
  const late = await kit.request(body)
  assert.equal(late.status, 200)
  assert.equal((await late.json()).stop_reason, "end_turn")
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume.id, conversations[0].id)
  assert.match(kit.tuiRuns[1].prompt, /lemon found/)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, /<conversation_history>/)
})

test("a planner step's thinking and usage go out once even if it requests two tools", async t => {
  const kit = await createBridgeKit({
    runTui: async (_file, { mcp, observer }) => {
      const steps = (inputTokens, outputTokens, cacheReadTokens, count, toolCalls) =>
        observer.progress({ inputTokens, outputTokens, cacheReadTokens, steps: count, toolCalls })
      const read = path => kit.control({ token: mcp.token, kind: "call", name: mcp.tools[0].name, arguments: { path } })
      observer.phase("ready")
      observer.phase("submitted")
      const call = read("lemon.txt")
      // The MCP call can arrive before the polled transcript shows its planner step.
      setTimeout(() => {
        observer.toolThinking("compare the two files")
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
  assert.deepEqual(first.content.map(block => block.type), ["thinking", "tool_use"])
  assert.equal(first.content[0].thinking, "compare the two files")
  assert.equal(first.content[1].input.path, "lemon.txt")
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
        new Promise(resolve => signal.addEventListener("abort", () => resolve(null), { once: true })),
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
  const invalid = [{ type: "image", source: { type: "base64", media_type: "image/gif", data: "AAAA" } }]
  assert.equal((await kit.request(followUp(invalid))).status, 400)
  assert.equal(runs[0].signal.aborted, false)
  const reply = await kit.request(followUp("Already found: lemon."))
  assert.equal(reply.status, 200)
  assert.deepEqual((await reply.json()).content, [{ type: "text", text: "no more tools" }])
  assert.equal(runs.length, 2)
  assert.equal(runs[0].signal.aborted, true)
  assert.equal(runs[1].mcp, undefined)
  assert.match(runs[1].prompt, /Already found: lemon\./)
})

test("a failed native turn is returned without retry or fallback", async t => {
  const kit = await createBridgeKit({
    runTui: async () => { throw Object.assign(new Error("turn interrupted"), { statusCode: 504 }) },
  })
  t.after(() => kit.dispose())
  const response = await kit.request(request)
  assert.equal(response.status, 504)
  assert.equal(kit.tuiRuns.length, 1)
})

test("an unsupported host does not attempt another transport", async t => {
  const kit = await createBridgeKit({ platform: "win32" })
  t.after(() => kit.dispose())
  assert.equal((await kit.request(request)).status, 503)
  assert.equal(kit.tuiRuns.length, 0)
})

test("the native process limit rejects excess turns and cancellation releases a slot", async t => {
  let started
  const pending = new Promise(resolve => { started = resolve })
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROCS: "1" },
    runTui: async (_file, { signal }) => {
      if (kit.tuiRuns.length > 1) return { text: "next turn completed" }
      started()
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
      throw Object.assign(new Error("turn cancelled"), { statusCode: 499 })
    },
  })
  t.after(() => kit.dispose())
  const controller = new AbortController()
  t.after(() => controller.abort())
  const turn = kit.fetch(new Request(MESSAGES_URL, { method: "POST", body: JSON.stringify(request), signal: controller.signal }))
  // Surface an early response rather than waiting forever if routing regresses.
  assert.equal(await Promise.race([pending.then(() => "started"), turn.then(response => response.status)]), "started")
  assert.equal((await kit.request(baseBody())).status, 503)
  assert.equal(kit.tuiRuns.length, 1)
  controller.abort()
  assert.equal((await turn).status, 499)
  assert.equal((await readSse(await kit.request(request))).stopReason, "end_turn")
  assert.equal(kit.tuiRuns.length, 2)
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
