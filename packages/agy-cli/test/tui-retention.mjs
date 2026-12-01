import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { baseBody, createBridgeKit } from "./testkit.mjs"
import { after, answerKept, removed, request } from "./tui-fixtures.mjs"

const OVERSIZED_FILLER = "filler line 0123456789abcdef\n".repeat(6000)
const STEP_LIMIT_BYTES = 144 * 1024

test("an oversized history submits ordered inputSteps in one native turn and resumes normally on follow-up", async t => {
  const conversations = []
  const kit = await createBridgeKit({
    runTui: (_file, args) => ({ ...answerKept(kit, conversations, args), text: "lemon", inputTokens: 7, outputTokens: 2 }),
  })
  t.after(() => kit.dispose())
  const opening = { ...baseBody(), stream: false, messages: [
    { role: "user", content: `The test word is lemon.\n${OVERSIZED_FILLER}` }, ...request.messages.slice(1),
  ] }
  const reply = await kit.request(opening)
  assert.equal(reply.status, 200)
  assert.equal(kit.tuiRuns.length, 1)
  const [firstRun] = kit.tuiRuns
  assert.ok(firstRun.mcp)
  assert.equal(firstRun.resume, undefined)
  assert.ok(Array.isArray(firstRun.inputSteps) && firstRun.inputSteps.length > 1)
  assert.ok(firstRun.inputSteps.every(step => Buffer.byteLength(step) <= STEP_LIMIT_BYTES))
  assert.ok(!firstRun.prompt.includes("The test word is lemon."))
  assert.ok(!firstRun.prompt.includes("filler line"))
  const joined = firstRun.inputSteps.join("")
  assert.ok(joined.includes("The test word is lemon."))
  assert.ok(joined.includes(OVERSIZED_FILLER))
  assert.ok(joined.includes("What is the test word?"))
  assert.doesNotMatch(joined, /<prompt_batch\b/)
  const message = await reply.json()
  assert.deepEqual(message.content, [{ type: "text", text: "lemon" }])
  assert.equal(message.usage.input_tokens, 7)
  assert.equal(message.usage.output_tokens, 2)

  const followup = await kit.request(after(opening, message, "Spell it backwards."))
  assert.equal(followup.status, 200)
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume?.id, conversations[0].id)
  assert.equal(kit.tuiRuns[1].inputSteps, undefined)
  assert.match(kit.tuiRuns[1].prompt, /Spell it backwards\./)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, /The test word is lemon\.|filler line|<conversation_history>/)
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
