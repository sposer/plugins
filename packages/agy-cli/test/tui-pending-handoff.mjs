import assert from "node:assert/strict"
import { once } from "node:events"
import fs from "node:fs"
import { test } from "node:test"
import { baseBody, createBridgeKit, readSse, tick } from "./testkit.mjs"
import {
  after,
  answerKept,
  INVALID_GIF,
  scopedPendingInit,
  scopedPendingRequest,
  waitAbort,
  withResult,
} from "./tui-fixtures.mjs"

const NO_FULL_REPLAY = /<conversation_history>|<external_system_instructions>|The test word is lemon\.|Follow workspace rules\./

// Opens one pending MCP call on the first tool-enabled turn, optionally holds shutdown
// behind a barrier, and optionally probes a pre-ready startup call on resume.
async function createPendingToolTurn({ env, holdClose = false, keepOnAbort = true, probeStartupRetry = false, replyText = () => "continued" } = {}) {
  const conversations = []
  const oldReplies = []
  const startupReplies = []
  let notifyClosing
  let releaseClose = () => {}
  const closing = new Promise(resolve => { notifyClosing = resolve })
  const allowClose = holdClose ? new Promise(resolve => { releaseClose = resolve }) : Promise.resolve()
  let openedTool = false
  let probedStartup = false
  const kit = await createBridgeKit({
    env,
    runTui: async (_file, args) => {
      const result = answerKept(kit, conversations, args)
      if (!openedTool) {
        openedTool = true
        args.observer?.phase("ready")
        args.observer?.phase("submitted")
        args.observer?.progress({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 1, toolCalls: 1 })
        const call = kit.control({ token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "lemon.txt" } })
        oldReplies.push(call)
        const outcome = await Promise.race([call, waitAbort(args.signal)])
        if (outcome !== null) return { ...result, text: outcome.result.content[0].text }
        notifyClosing()
        await allowClose
        throw Object.assign(new Error("turn cancelled"), {
          statusCode: 499,
          ...(keepOnAbort && result.conversation ? { conversation: result.conversation } : {}),
        })
      }
      if (probeStartupRetry && args.resume?.id === conversations[0]?.id && !probedStartup) {
        probedStartup = true
        startupReplies.push(await Promise.race([
          kit.control({ token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "lemon.txt" } }),
          waitAbort(args.signal),
        ]))
      }
      args.observer?.phase("ready")
      args.observer?.phase("submitted")
      return { ...result, text: replyText(args) }
    },
  })
  return { kit, conversations, oldReplies, startupReplies, closing, releaseClose }
}

const withResultAndSteer = (initial, content, value, steer) => ({ ...initial, stream: false, messages: [
  ...structuredClone(initial.messages),
  { role: "assistant", content: structuredClone(content) },
  { role: "user", content: [{ type: "tool_result", tool_use_id: content.at(-1).id, content: value }, { type: "text", text: steer }] },
] })

const withStandaloneUser = (initial, content, text) => ({ ...initial, stream: false, messages: [
  ...structuredClone(initial.messages),
  { role: "assistant", content: structuredClone(content) },
  { role: "user", content: text },
] })

const withUserAndDeveloper = (initial, content, text, notice) => ({ ...initial, stream: false, messages: [
  ...structuredClone(initial.messages),
  { role: "assistant", content: structuredClone(content) },
  { role: "user", content: text },
  { role: "developer", content: notice },
] })

// Bounds a pre-release race so a regression fails fast instead of hanging until timeout.
async function waitBeforeRelease(promises, ms = 500) {
  let timer
  try {
    return await Promise.race([...promises, new Promise(resolve => { timer = setTimeout(() => resolve(null), ms) })])
  } finally {
    clearTimeout(timer)
  }
}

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

test("steered tool_result and scoped standalone follow-up replay in full when no retained conversation exists", async t => {
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()

  const liveNoRetain = await createPendingToolTurn({ keepOnAbort: false, replyText: () => "replayed steer" })
  t.after(() => liveNoRetain.kit.dispose())
  const pendingA = await readSse(await liveNoRetain.kit.request(initial, init))
  const steeredRes = await liveNoRetain.kit.request(withResultAndSteer(initial, pendingA.content, "lemon found", "Summarize instead."), init)
  assert.equal(steeredRes.status, 200)
  assert.equal(await liveNoRetain.oldReplies[0], null)
  assert.equal(liveNoRetain.kit.tuiRuns[0].signal.aborted, true)
  assert.equal(liveNoRetain.kit.tuiRuns.length, 2)
  assert.equal(liveNoRetain.kit.tuiRuns[1].resume, undefined)
  assert.match(liveNoRetain.kit.tuiRuns[1].prompt, /<conversation_history>[\s\S]*The test word is lemon\./)
  assert.match(liveNoRetain.kit.tuiRuns[1].prompt, /lemon found[\s\S]*Summarize instead\./)

  const retentionOff = await createPendingToolTurn({ env: { AGY_BRIDGE_MAX_CONVERSATIONS: "0" }, replyText: () => "replayed standalone" })
  t.after(() => retentionOff.kit.dispose())
  const pendingB = await readSse(await retentionOff.kit.request(initial, init))
  const standaloneRes = await retentionOff.kit.request(withStandaloneUser(initial, pendingB.content, "Answer from memory."), init)
  assert.equal(standaloneRes.status, 200)
  assert.equal(await retentionOff.oldReplies[0], null)
  assert.equal(retentionOff.kit.tuiRuns[0].signal.aborted, true)
  assert.equal(retentionOff.kit.tuiRuns.length, 2)
  assert.equal(retentionOff.kit.tuiRuns[1].resume, undefined)
  assert.match(retentionOff.kit.tuiRuns[1].prompt, /<conversation_history>[\s\S]*The test word is lemon\./)
  assert.match(retentionOff.kit.tuiRuns[1].prompt, /Answer from memory\./)
  assert.doesNotMatch(retentionOff.kit.tuiRuns[1].prompt, /\[tool result\b/i)

  const endedOff = await createPendingToolTurn({
    env: { AGY_BRIDGE_TOOL_TIMEOUT_MS: "20", AGY_BRIDGE_MAX_CONVERSATIONS: "0" },
    replyText: () => "replayed ended",
  })
  t.after(() => endedOff.kit.dispose())
  const pendingC = await readSse(await endedOff.kit.request(initial, init))
  if (!endedOff.kit.tuiRuns[0].signal.aborted) await once(endedOff.kit.tuiRuns[0].signal, "abort", { signal: AbortSignal.timeout(1000) })
  await tick()
  assert.equal(await endedOff.oldReplies[0], null)
  const endedRes = await endedOff.kit.request(withStandaloneUser(initial, pendingC.content, "Answer from memory."), init)
  assert.equal(endedRes.status, 200)
  assert.equal(endedOff.kit.tuiRuns.length, 2)
  assert.equal(endedOff.kit.tuiRuns[1].resume, undefined)
  assert.match(endedOff.kit.tuiRuns[1].prompt, /<conversation_history>[\s\S]*The test word is lemon\./)
})

test("invalid input alongside steering or a scoped standalone follow-up leaves the live pending turn open", async t => {
  const { kit } = await createPendingToolTurn()
  t.after(() => kit.dispose())
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))

  const invalidSteered = { ...initial, stream: false, messages: [
    ...initial.messages,
    { role: "assistant", content: pending.content },
    { role: "user", content: [
      { type: "tool_result", tool_use_id: pending.content.at(-1).id, content: "lemon found" },
      { type: "text", text: "Change direction." },
      INVALID_GIF,
    ] },
  ] }
  assert.equal((await kit.request(invalidSteered, init)).status, 400)
  assert.equal(kit.tuiRuns[0].signal.aborted, false)

  const invalidStandalone = { ...initial, stream: false, messages: [
    ...initial.messages,
    { role: "assistant", content: pending.content },
    { role: "user", content: [{ type: "text", text: "Cancel reading lemon.txt." }, INVALID_GIF] },
  ] }
  assert.equal((await kit.request(invalidStandalone, init)).status, 400)
  assert.equal(kit.tuiRuns[0].signal.aborted, false)

  const accepted = await kit.request(withResult(initial, pending.content, "lemon found"), init)
  assert.equal(accepted.status, 200)
  assert.deepEqual((await accepted.json()).content, [{ type: "text", text: "lemon found" }])
  assert.equal(kit.tuiRuns.length, 1)
})

test("live tool_result with steering skips the old MCP socket and continues the same conversation without full history", async t => {
  const { kit, conversations, oldReplies, startupReplies } = await createPendingToolTurn({ probeStartupRetry: true, replyText: () => "steered reply" })
  t.after(() => kit.dispose())
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))
  assert.equal(pending.stopReason, "tool_use")
  const original = conversations[0]

  const response = await kit.request(withResultAndSteer(initial, pending.content, "lemon found", "Stop reading files and summarize instead."), init)
  assert.equal(response.status, 200)
  const reply = await response.json()
  assert.equal(reply.stop_reason, "end_turn")
  assert.deepEqual(reply.content, [{ type: "text", text: "steered reply" }])
  assert.equal(await oldReplies[0], null)
  assert.equal(kit.tuiRuns[0].signal.aborted, true)
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume?.id, original.id)
  assert.equal(kit.tuiRuns[1].resume?.directory, original.directory)
  assert.equal(startupReplies[0]?.error?.code, -32603)
  assert.match(kit.tuiRuns[1].prompt, /lemon found/)
  assert.match(kit.tuiRuns[1].prompt, /Stop reading files and summarize instead\./)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, NO_FULL_REPLAY)
})

test("scoped standalone instruction continues a live pending tool conversation without fabricating a result or rerunning the old tool", async t => {
  const { kit, conversations, oldReplies, startupReplies } = await createPendingToolTurn({ probeStartupRetry: true, replyText: () => "switched direction" })
  t.after(() => kit.dispose())
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))
  assert.equal(pending.stopReason, "tool_use")
  const original = conversations[0]

  const response = await kit.request(withStandaloneUser(initial, pending.content, "Cancel reading lemon.txt and answer from memory."), init)
  assert.equal(response.status, 200)
  const reply = await response.json()
  assert.equal(reply.stop_reason, "end_turn")
  assert.deepEqual(reply.content, [{ type: "text", text: "switched direction" }])
  assert.equal(await oldReplies[0], null)
  assert.equal(kit.tuiRuns[0].signal.aborted, true)
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume?.id, original.id)
  assert.equal(kit.tuiRuns[1].resume?.directory, original.directory)
  assert.equal(startupReplies.length, 1)
  assert.equal(startupReplies[0]?.error?.code, -32603)
  assert.match(kit.tuiRuns[1].prompt, /Cancel reading lemon\.txt and answer from memory\./)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, /\[tool result\b/i)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, NO_FULL_REPLAY)
})

test("matching standalone instruction without tool_result recovers an already-ended pending conversation", async t => {
  const { kit, conversations, oldReplies, startupReplies } = await createPendingToolTurn({
    env: { AGY_BRIDGE_TOOL_TIMEOUT_MS: "20" },
    probeStartupRetry: true,
    replyText: () => "recovered without tool result",
  })
  t.after(() => kit.dispose())
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))
  assert.equal(pending.stopReason, "tool_use")
  const original = conversations[0]
  const { signal, mcp } = kit.tuiRuns[0]
  if (!signal.aborted) await once(signal, "abort", { signal: AbortSignal.timeout(1000) })
  await tick()
  assert.equal(await oldReplies[0], null)
  assert.equal((await kit.control({ token: mcp.token, kind: "list" })).error.code, -32603)

  const late = await kit.request(withStandaloneUser(initial, pending.content, "Skip the file and answer from memory."), init)
  assert.equal(late.status, 200)
  const reply = await late.json()
  assert.equal(reply.stop_reason, "end_turn")
  assert.deepEqual(reply.content, [{ type: "text", text: "recovered without tool result" }])
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume?.id, original.id)
  assert.equal(kit.tuiRuns[1].resume?.directory, original.directory)
  assert.equal(startupReplies.length, 1)
  assert.equal(startupReplies[0]?.error?.code, -32603)
  assert.match(kit.tuiRuns[1].prompt, /Skip the file and answer from memory\./)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, /\[tool result\b/i)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, NO_FULL_REPLAY)
})

test("edited history and foreign call IDs cannot resume a live pending conversation", async t => {
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()

  const live = await createPendingToolTurn({ replyText: () => "replayed" })
  t.after(() => live.kit.dispose())
  const pending = await readSse(await live.kit.request(initial, init))
  const foreignContent = [{ ...pending.content.at(-1), id: "toolu_foreign00000000000000000001" }]

  const editedStandalone = withStandaloneUser(initial, pending.content, "Answer from edited history.")
  editedStandalone.messages[0].content = "The test word is lime."
  assert.equal((await live.kit.request(editedStandalone, init)).status, 200)
  assert.equal(live.kit.tuiRuns[0].signal.aborted, false)
  assert.equal(live.kit.tuiRuns.at(-1).resume, undefined)
  assert.match(live.kit.tuiRuns.at(-1).prompt, /<conversation_history>[\s\S]*The test word is lime\./)

  for (const body of [
    withStandaloneUser(initial, foreignContent, "Foreign call follow-up."),
    withResultAndSteer(initial, foreignContent, "foreign result", "Steer foreign."),
  ]) {
    assert.equal((await live.kit.request(body, init)).status, 200)
    assert.equal(live.kit.tuiRuns[0].signal.aborted, false)
    assert.equal(live.kit.tuiRuns.at(-1).resume, undefined)
    assert.match(live.kit.tuiRuns.at(-1).prompt, /<conversation_history>/)
  }

  // Live turn remained untouched by non-matching probes and still takes its own result.
  const finished = await live.kit.request(withResult(initial, pending.content, "lemon found"), init)
  assert.equal(finished.status, 200)
  assert.deepEqual((await finished.json()).content, [{ type: "text", text: "lemon found" }])
  assert.equal(live.kit.tuiRuns.length, 4)

  // Edited history with the real exposed call ID + steering must never resume the original conversation.
  const steeredEdit = await createPendingToolTurn({ replyText: () => "edited steer" })
  t.after(() => steeredEdit.kit.dispose())
  const pending2 = await readSse(await steeredEdit.kit.request(initial, init))
  const editedSteer = withResultAndSteer(initial, pending2.content, "edited result", "Steer after edit.")
  editedSteer.messages[0].content = "The test word is lime."
  assert.equal((await steeredEdit.kit.request(editedSteer, init)).status, 200)
  assert.equal(steeredEdit.kit.tuiRuns[1].resume, undefined)
  assert.match(steeredEdit.kit.tuiRuns[1].prompt, /<conversation_history>[\s\S]*The test word is lime\./)
  if (steeredEdit.kit.tuiRuns[0].signal.aborted) assert.equal(await steeredEdit.oldReplies[0], null)
  const genuine = await steeredEdit.kit.request(withResult(initial, pending2.content, "lemon found"), init)
  assert.equal(genuine.status, 200)
  if (steeredEdit.kit.tuiRuns.length === 3) assert.equal(steeredEdit.kit.tuiRuns[2].resume?.id, steeredEdit.conversations[0].id)
})

test("edited history, foreign call IDs, and mismatched context cannot consume an ended pending conversation", async t => {
  const { kit, conversations, oldReplies } = await createPendingToolTurn({ env: { AGY_BRIDGE_TOOL_TIMEOUT_MS: "20" }, replyText: () => "handled" })
  t.after(() => kit.dispose())
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))
  const original = conversations[0]
  if (!kit.tuiRuns[0].signal.aborted) await once(kit.tuiRuns[0].signal, "abort", { signal: AbortSignal.timeout(1000) })
  await tick()
  assert.equal(await oldReplies[0], null)

  const foreignContent = [{ ...pending.content.at(-1), id: "toolu_foreign00000000000000000002" }]
  const editedStandalone = withStandaloneUser(initial, pending.content, "Edited standalone.")
  editedStandalone.messages[0].content = "The test word is lime."
  const editedSteer = withResultAndSteer(initial, pending.content, "edited result", "Edited steer.")
  editedSteer.messages[0].content = "The test word is lime."

  for (const [label, body, reqInit] of [
    ["edited standalone", editedStandalone, init],
    ["foreign ID standalone", withStandaloneUser(initial, foreignContent, "Foreign standalone."), init],
    ["edited steered tool_result", editedSteer, init],
    ["foreign ID steered tool_result", withResultAndSteer(initial, foreignContent, "foreign result", "Foreign steer."), init],
    ["different scope", withStandaloneUser(initial, pending.content, "Other scope."), scopedPendingInit({ "X-Magpie-Session": "other" })],
    ["different workDir", withStandaloneUser(initial, pending.content, "Other dir."), scopedPendingInit({ "X-Magpie-Work-Dir": "/workspace/other" })],
    ["different selection", withStandaloneUser(initial, pending.content, "Other effort."), scopedPendingInit({ "X-Magpie-Effort": "high" })],
    ["different instructions", { ...withStandaloneUser(initial, pending.content, "Other system."), system: "Different rules." }, init],
  ]) {
    const res = await kit.request(body, reqInit)
    assert.equal(res.status, 200, label)
    assert.equal(kit.tuiRuns.at(-1).resume, undefined, label)
    assert.match(kit.tuiRuns.at(-1).prompt, /<conversation_history>/, label)
  }

  // The retained conversation is still intact for the genuine matching follow-up.
  const recovered = await kit.request(withResult(initial, pending.content, "lemon found"), init)
  assert.equal(recovered.status, 200)
  assert.equal(kit.tuiRuns.at(-1).resume?.id, original.id)
  assert.equal(kit.tuiRuns.at(-1).resume?.directory, original.directory)
})

test("continuing a pending tool turn after oversized inputSteps history resumes without re-injecting inputSteps and delivers the tool result once", async t => {
  const resultToken = "UNIQUE_LEMON_RESULT_8472"
  const oversizedFiller = "filler line 0123456789abcdef\n".repeat(6000)
  const { kit, conversations, oldReplies, startupReplies } = await createPendingToolTurn({
    probeStartupRetry: true,
    replyText: args => args.prompt.includes("One more detail.") ? "follow-up done" : "summary done",
  })
  t.after(() => kit.dispose())
  const init = scopedPendingInit()
  const initial = scopedPendingRequest({ messages: [
    { role: "user", content: `The test word is lemon.\n${oversizedFiller}` },
    { role: "assistant", content: "Noted." },
    { role: "user", content: "Read lemon.txt." },
  ] })

  const pending = await readSse(await kit.request(initial, init))
  assert.equal(pending.stopReason, "tool_use")
  assert.equal(kit.tuiRuns.length, 1)
  const [openingRun] = kit.tuiRuns
  assert.ok(openingRun.mcp)
  assert.ok(Array.isArray(openingRun.inputSteps) && openingRun.inputSteps.length > 1)
  assert.ok(openingRun.inputSteps.every(step => Buffer.byteLength(step) <= 144 * 1024))
  assert.ok(!openingRun.prompt.includes("The test word is lemon."))
  assert.ok(!openingRun.prompt.includes("filler line"))
  const openingText = openingRun.inputSteps.join("")
  assert.ok(openingText.includes("The test word is lemon."))
  assert.ok(openingText.includes("Read lemon.txt."))
  assert.doesNotMatch(openingText, /<prompt_batch\b/)
  const original = conversations[0]

  const steeredBody = withResultAndSteer(initial, pending.content, resultToken, "Summarize without reading more files.")
  const steeredRes = await kit.request(steeredBody, init)
  assert.equal(steeredRes.status, 200)
  const steeredReply = await steeredRes.json()
  assert.equal(steeredReply.stop_reason, "end_turn")
  assert.deepEqual(steeredReply.content, [{ type: "text", text: "summary done" }])
  assert.equal(await oldReplies[0], null)
  assert.equal(kit.tuiRuns[0].signal.aborted, true)
  assert.equal(kit.tuiRuns.length, 2)

  const resumedRun = kit.tuiRuns[1]
  assert.ok(resumedRun.mcp)
  assert.equal(resumedRun.resume?.id, original.id)
  assert.equal(resumedRun.resume?.directory, original.directory)
  assert.equal(resumedRun.resume?.inputs, original.inputs)
  assert.equal(resumedRun.inputSteps, undefined)
  assert.equal(startupReplies[0]?.error?.code, -32603)
  assert.equal(resumedRun.prompt.split(resultToken).length - 1, 1)
  assert.match(resumedRun.prompt, /Summarize without reading more files\./)
  assert.doesNotMatch(resumedRun.prompt, /<prompt_batch\b|filler line/)
  assert.doesNotMatch(resumedRun.prompt, NO_FULL_REPLAY)

  const nextRes = await kit.request(after(steeredBody, steeredReply, "One more detail."), init)
  assert.equal(nextRes.status, 200)
  assert.equal(kit.tuiRuns.length, 3)
  assert.equal(kit.tuiRuns[2].resume?.id, original.id)
  assert.equal(kit.tuiRuns[2].resume?.inputs, original.inputs + 1)
  assert.equal(kit.tuiRuns[2].inputSteps, undefined)
  assert.ok(kit.tuiRuns.every(run => run.mcp))
  const totalDeliveries = kit.tuiRuns.reduce((sum, run) => {
    const texts = [run.prompt, ...(run.inputSteps ?? [])].join("")
    return sum + (texts.split(resultToken).length - 1)
  }, 0)
  assert.equal(totalDeliveries, 1)
})

test("retrying after a recorded tool result fails keeps the original directory bound to the real call ID", async t => {
  const conversations = []
  let firstTurn = true
  const kit = await createBridgeKit({
    runTui: async (_file, args) => {
      const result = answerKept(kit, conversations, args)
      args.observer?.phase("ready")
      args.observer?.phase("submitted")
      if (firstTurn) {
        firstTurn = false
        args.observer?.progress({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 1, toolCalls: 1 })
        const outcome = await Promise.race([
          kit.control({ token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "lemon.txt" } }),
          waitAbort(args.signal),
        ])
        assert.notEqual(outcome, null)
        args.observer?.toolRecorded(1)
        throw Object.assign(new Error("native model failure"), { statusCode: 502, conversation: result.conversation })
      }
      return { ...result, text: args.resume ? "recovered retry" : "replayed retry" }
    },
  })
  t.after(() => kit.dispose())
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))
  assert.equal(pending.stopReason, "tool_use")
  const original = conversations[0]

  const genuineRetry = withResult(initial, pending.content, "lemon found")
  assert.equal((await kit.request(genuineRetry, init)).status, 502)
  assert.equal(fs.existsSync(original.directory), true)

  // Replace both tool_use.id and tool_result.tool_use_id: historyKey normalizes IDs,
  // so only the recovery key's exact call ID keeps the original directory.
  const swappedContent = [{ ...pending.content.at(-1), id: "toolu_swapped000000000000000001" }]
  assert.equal((await kit.request(withResult(initial, swappedContent, "lemon found"), init)).status, 200)
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume, undefined)
  assert.notEqual(conversations[1].directory, original.directory)
  assert.match(kit.tuiRuns[1].prompt, /<conversation_history>/)
  assert.equal(fs.existsSync(original.directory), true)

  const recoveredRes = await kit.request(genuineRetry, init)
  assert.equal(recoveredRes.status, 200)
  assert.deepEqual((await recoveredRes.json()).content, [{ type: "text", text: "recovered retry" }])
  assert.equal(kit.tuiRuns.length, 3)
  assert.equal(kit.tuiRuns[2].resume?.id, original.id)
  assert.equal(kit.tuiRuns[2].resume?.directory, original.directory)
  assert.doesNotMatch(kit.tuiRuns[2].prompt, /<conversation_history>|lemon found/)
  assert.equal(fs.existsSync(original.directory), true)
})

test("a recorded standalone handoff keeps its exposed call ID on retry even without a tool result", async t => {
  const { kit, conversations } = await createPendingToolTurn({ replyText: args => {
    if (args.resume?.recovery === "pending_result") {
      throw Object.assign(new Error("failed after recording the redirected task"), { statusCode: 502, conversation: conversations.at(-1) })
    }
    return "done"
  } })
  t.after(() => kit.dispose())
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const { content } = await readSse(await kit.request(initial, init))
  const task = withStandaloneUser(initial, content, "Follow the new task instead.")
  assert.equal((await kit.request(task, init)).status, 502)
  const original = kit.tuiRuns.at(-1).resume.directory

  const unrelated = structuredClone(task)
  unrelated.messages.at(-2).content.at(-1).id = "toolu_different"
  assert.equal((await kit.request(unrelated, init)).status, 200)
  assert.equal(kit.tuiRuns.at(-1).resume, undefined)
  assert.equal((await kit.request(task, init)).status, 200)
  assert.equal(kit.tuiRuns.at(-1).resume.directory, original)
  assert.doesNotMatch(kit.tuiRuns.at(-1).prompt, /Follow the new task instead/)
})

test("competing follow-ups for the same closing live pending call return 409 and run only one handoff", async t => {
  const { kit, conversations, oldReplies, closing, releaseClose } = await createPendingToolTurn({ holdClose: true, replyText: () => "single handoff" })
  t.after(async () => { releaseClose(); await kit.dispose() })
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))
  assert.equal(pending.stopReason, "tool_use")
  const original = conversations[0]

  const firstReq = kit.request(withResultAndSteer(initial, pending.content, "lemon found", "Summarize instead."), init)
  await closing
  const secondReq = kit.request(withResultAndSteer(initial, pending.content, "lemon found", "Competing steer."), init)
  const early = await waitBeforeRelease([firstReq, secondReq])
  releaseClose()
  const [firstRes, secondRes] = await Promise.all([firstReq, secondReq])

  assert.equal(early?.status, 409)
  assert.deepEqual([firstRes.status, secondRes.status].sort((a, b) => a - b), [200, 409])
  assert.equal(firstRes.status, 200)
  assert.equal(secondRes.status, 409)
  const reply = await firstRes.json()
  assert.equal(reply.stop_reason, "end_turn")
  assert.deepEqual(reply.content, [{ type: "text", text: "single handoff" }])
  assert.equal(await oldReplies[0], null)
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume?.id, original.id)
  assert.equal(kit.tuiRuns[1].resume?.directory, original.directory)
  assert.match(kit.tuiRuns[1].prompt, /lemon found/)
  assert.match(kit.tuiRuns[1].prompt, /Summarize instead\./)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, /Competing steer\.|<conversation_history>/)
})

test("competing follow-ups for a timed-out closing pending call return 409 and honor a trailing user task before a developer notice", async t => {
  const { kit, conversations, oldReplies, closing, releaseClose } = await createPendingToolTurn({
    env: { AGY_BRIDGE_TOOL_TIMEOUT_MS: "20" },
    holdClose: true,
    replyText: () => "continued with notice",
  })
  t.after(async () => { releaseClose(); await kit.dispose() })
  const initial = scopedPendingRequest()
  const init = scopedPendingInit()
  const pending = await readSse(await kit.request(initial, init))
  assert.equal(pending.stopReason, "tool_use")
  const original = conversations[0]

  await closing
  const firstReq = kit.request(withUserAndDeveloper(
    initial, pending.content, "Cancel reading lemon.txt and answer from memory.", "Developer notice: stay concise."), init)
  const secondReq = kit.request(withUserAndDeveloper(
    initial, pending.content, "Competing user task on the same pending call.", "Developer notice: competing."), init)
  const early = await waitBeforeRelease([firstReq, secondReq])
  releaseClose()
  const [firstRes, secondRes] = await Promise.all([firstReq, secondReq])

  assert.equal(early?.status, 409)
  assert.deepEqual([firstRes.status, secondRes.status].sort((a, b) => a - b), [200, 409])
  const firstWon = firstRes.status === 200
  const reply = await (firstWon ? firstRes : secondRes).json()
  assert.equal(reply.stop_reason, "end_turn")
  assert.deepEqual(reply.content, [{ type: "text", text: "continued with notice" }])
  assert.equal(await oldReplies[0], null)
  assert.equal(kit.tuiRuns.length, 2)
  assert.equal(kit.tuiRuns[1].resume?.id, original.id)
  assert.equal(kit.tuiRuns[1].resume?.directory, original.directory)
  assert.match(kit.tuiRuns[1].prompt, firstWon
    ? /Cancel reading lemon\.txt and answer from memory\./
    : /Competing user task on the same pending call\./)
  assert.match(kit.tuiRuns[1].prompt, firstWon ? /Developer notice: stay concise\./ : /Developer notice: competing\./)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, firstWon
    ? /Competing user task on the same pending call\.|Developer notice: competing\./
    : /Cancel reading lemon\.txt and answer from memory\.|Developer notice: stay concise\./)
  assert.doesNotMatch(kit.tuiRuns[1].prompt, /\[tool result\b|<conversation_history>/i)
})
