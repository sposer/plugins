import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { baseBody, createBridgeKit } from "./testkit.mjs"
import { after, answerKept, removed, request } from "./tui-fixtures.mjs"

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

test("a recorded batch cursor skips the recorded first batch only when an equal-length billing header change is in the unsent tail", async t => {
  const headerA = "x-anthropic-billing-header: cc_version=2.1.0.111; cch=11111;"
  const headerB = "x-anthropic-billing-header: cc_version=2.1.0.222; cch=22222;"
  assert.equal(Buffer.byteLength(headerA), Buffer.byteLength(headerB))

  const failFirstBatch = async () => {
    const conversations = []
    let attempts = 0
    const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROMPT_BYTES: "4096" },
      runTui: async (_file, args) => {
        const result = answerKept(kit, conversations, args)
        if (++attempts === 1) throw Object.assign(new Error("native failure"), { statusCode: 500, conversation: result.conversation })
        return result
      } })
    t.after(() => kit.dispose())
    return { kit, conversations }
  }

  // Positive case: the equal-length billing header value changes only in the unsent tail.
  const tail = await failFirstBatch()
  const tailBody = header => ({ ...baseBody(), stream: false, messages: [
    { role: "user", content: `Earlier history. ${"filler ".repeat(1400)}` },
    request.messages[1],
    { role: "user", content: `${header}\nWhat is the test word?` },
  ] })
  assert.equal((await tail.kit.request(tailBody(headerA))).status, 500)
  assert.equal(tail.kit.tuiRuns.length, 1)
  assert.ok(!tail.kit.tuiRuns[0].prompt.includes("cch=11111"))
  assert.equal((await tail.kit.request(tailBody(headerB))).status, 200)
  const tailRetry = tail.kit.tuiRuns.slice(1)
  assert.ok(tailRetry.length >= 2)
  assert.equal(tailRetry[0].resume?.id, tail.conversations[0].id)
  assert.equal(tailRetry[0].resume?.inputs, 1)
  assert.ok(tailRetry.every(run => run.prompt !== tail.kit.tuiRuns[0].prompt))
  assert.ok(tailRetry.at(-1).mcp)
  assert.match(tailRetry.at(-1).prompt, /cch=22222/)

  // Negative case: the equal-length billing header value changes inside the already-recorded first batch.
  const head = await failFirstBatch()
  const headBody = header => ({ ...baseBody(), stream: false, messages: [
    { role: "user", content: `${header}\nEarlier history. ${"filler ".repeat(1400)}` },
    ...request.messages.slice(1),
  ] })
  assert.equal((await head.kit.request(headBody(headerA))).status, 500)
  assert.equal(head.kit.tuiRuns.length, 1)
  assert.match(head.kit.tuiRuns[0].prompt, /cch=11111/)
  assert.equal((await head.kit.request(headBody(headerB))).status, 200)
  const headRetry = head.kit.tuiRuns.slice(1)
  assert.ok(headRetry.length >= 3)
  assert.equal(headRetry[0].resume, undefined)
  assert.ok(headRetry.every(run => run.resume?.id !== head.conversations[0].id))
  assert.match(headRetry[0].prompt, /cch=22222/)
  assert.ok(headRetry.at(-1).mcp)
})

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

test("completed retention ignores a local-time system clock change but never ignores the same change in user history", async t => {
  const clockA = "The current local time is: 2026-11-29T20:18:11+08:00."
  const clockB = "The current local time is: 2026-11-29T20:19:42+08:00."
  const conversations = []
  const kit = await createBridgeKit({ runTui: (_file, args) => answerKept(kit, conversations, args) })
  t.after(() => kit.dispose())
  const opening = {
    ...request,
    stream: false,
    system: `Answer in one word.\n${clockA}`,
    messages: [
      { role: "user", content: `The test word is lemon.\n${clockA}` },
      ...request.messages.slice(1),
    ],
  }
  const first = await (await kit.request(opening)).json()
  const next = after(opening, first, "Spell it backwards.")

  // Same clock change inside user history text must replay in full and leave the kept conversation.
  const editedUserClock = structuredClone(next)
  editedUserClock.messages[0].content = `The test word is lemon.\n${clockB}`
  assert.equal((await kit.request(editedUserClock)).status, 200)
  assert.equal(kit.tuiRuns[1].resume, undefined)
  assert.match(kit.tuiRuns[1].prompt, /<conversation_history>[\s\S]*2026-11-29T20:19:42\+08:00/)

  // Changing only the local-time clock line in system instructions resumes the kept conversation.
  const nextSystemClock = { ...next, system: `Answer in one word.\n${clockB}` }
  assert.equal((await kit.request(nextSystemClock)).status, 200)
  assert.equal(kit.tuiRuns[2].resume, conversations[0])
  assert.match(kit.tuiRuns[2].prompt, /Spell it backwards\./)
  assert.doesNotMatch(kit.tuiRuns[2].prompt, /<conversation_history>|The test word is lemon\.|Answer in one word\./)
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
