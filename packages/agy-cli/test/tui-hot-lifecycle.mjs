import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import fsSync from "node:fs"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import vm from "node:vm"
import { tokenFile } from "../account.mjs"
import { transcriptFile } from "../tui-transcript.mjs"
import { baseBody, createBridgeKit, MESSAGES_URL, tick } from "./testkit.mjs"
import { after, removed, request, waitAbort } from "./tui-fixtures.mjs"

const require = createRequire(import.meta.url)
const INDEX_URL = new URL("../index.mjs", import.meta.url)
const CONV_ID = "00000000-0000-0000-0000-000000000010"
const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Mirrors LiveSession.handle in tui.mjs: pid, alive getter, closed Promise, idempotent close() and closeSync().
function createMockLive({ pid, onClose, onCloseSync } = {}) {
  let alive = true
  let closing = null
  let closeCalls = 0
  let closeSyncCalls = 0
  const closedDef = deferred()
  const handle = Object.freeze({
    get pid() { return pid ?? null },
    get alive() { return alive },
    get closed() { return closedDef.promise },
    close() {
      if (closing) return closing
      closeCalls++
      alive = false
      closing = Promise.resolve(onClose?.()).finally(() => closedDef.resolve())
      return closing
    },
    closeSync() {
      closeSyncCalls++
      alive = false
      onCloseSync?.()
      closedDef.resolve()
    },
  })
  return {
    handle,
    get closeCalls() { return closeCalls },
    get closeSyncCalls() { return closeSyncCalls },
    markUnhealthy() { alive = false },
    exitExternally() {
      alive = false
      closedDef.resolve()
    },
  }
}

function answerHot(kit, records, args, liveOptions = {}) {
  if (!args.keep) return { text: "ok" }
  const directory = args.resume?.directory ?? fsSync.mkdtempSync(path.join(kit.tmp, "hot-conv-"))
  const id = args.resume?.id ?? randomUUID()
  const inputs = (args.resume?.inputs ?? 0) + 1
  let liveObj
  if (args.hot) {
    if (args.resume?.live?.alive) {
      liveObj = records.find(item => item.live?.handle === args.resume.live)?.live
    }
    if (!liveObj) liveObj = createMockLive(typeof liveOptions === "function" ? liveOptions(args) : liveOptions)
  }
  const conversation = { directory, id, inputs, ...(liveObj ? { live: liveObj.handle } : {}) }
  const record = { conversation, live: liveObj, args }
  records.push(record)
  return { text: `reply-${inputs}`, conversation }
}

test("hot mainline reuses live handle and stable MCP token, enforces pre-submission gate, and cools when tool mode flips", async t => {
  const records = []
  const rejected = []
  let turnNum = 0
  let confirmed = false
  let checks = 0
  const kit = await createBridgeKit({
    runTui: async (_file, args) => {
      turnNum++
      const reply = answerHot(kit, records, args)
      if (turnNum === 1) {
        args.observer.phase("ready")
        args.observer.phase("submitted")
        return reply
      }
      if (turnNum === 2) {
        // 1) Pre-ready: checkSubmitted is unattached -> rejected.
        rejected.push(await kit.control({
          token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "a.txt" },
        }))
        // 2) Post-ready, pre-paste: still unattached -> rejected.
        args.observer.phase("ready")
        rejected.push(await kit.control({
          token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "b.txt" },
        }))
        // 3) Post-paste, pre-USER_INPUT: submissionCheck returns false -> rejected.
        args.observer.submissionCheck(async () => {
          checks++
          if (!confirmed) return false
          args.observer.phase("submitted")
          return true
        })
        rejected.push(await kit.control({
          token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "c.txt" },
        }))
        // 4) USER_INPUT confirmed: MCP call succeeds on the same stable token.
        confirmed = true
        const call = await kit.control({
          token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "ok.txt" },
        })
        args.observer.submissionCheck(null)
        return { ...reply, text: `tool:${call.result.content[0].text}` }
      }
      args.observer.phase("ready")
      args.observer.phase("submitted")
      return reply
    },
  })
  t.after(() => kit.dispose())

  const turn1Body = { ...baseBody(), stream: false }
  const r1 = await (await kit.request(turn1Body)).json()
  assert.equal(records[0].live.closeCalls, 0, "normal mainline completion must not close its live handle")
  assert.equal(records[0].live.handle.alive, true)
  const token1 = kit.tuiRuns[0].mcp.token

  // While idle, the token is unregistered from the control server.
  const idleCall = await kit.control({ token: token1, kind: "call", name: "Read", arguments: { path: "idle.txt" } })
  assert.equal(idleCall?.error?.code, -32603)

  // Turn 2 reuses the same live handle and the same MCP token, gating calls until submitted.
  const turn2Body = after(turn1Body, r1, "Use Read.")
  const r2Tool = await (await kit.request(turn2Body)).json()
  assert.equal(r2Tool.stop_reason, "tool_use")
  assert.equal(kit.tuiRuns[1].resume.live, records[0].live.handle)
  assert.equal(kit.tuiRuns[1].mcp.token, token1)
  assert.equal(rejected.length, 3)
  assert.deepEqual(rejected.map(item => item?.error?.code), [-32603, -32603, -32603])
  assert.equal(checks, 2)

  // Return the tool result so Turn 2 completes cleanly on the same live handle.
  const turn2ResultBody = {
    ...turn2Body,
    messages: [
      ...turn2Body.messages,
      { role: "assistant", content: r2Tool.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: r2Tool.content.at(-1).id, content: "found" }] },
    ],
  }
  const r2Done = await (await kit.request(turn2ResultBody)).json()
  assert.equal(r2Done.stop_reason, "end_turn")
  assert.deepEqual(r2Done.content, [{ type: "text", text: "tool:found" }])
  assert.equal(records[0].live.closeCalls, 0, "hot-reused turn must remain alive after normal completion")

  // Switching from tools to text-only cools the old live handle before cold-resuming.
  const turn3Body = { ...after(turn2ResultBody, r2Done, "Now answer in text only."), tools: [] }
  const r3 = await (await kit.request(turn3Body)).json()
  assert.equal(r3.stop_reason, "end_turn")
  assert.equal(records[0].live.closeCalls, 1)
  assert.equal(records[0].live.handle.alive, false)
  assert.equal(kit.tuiRuns[2].resume.directory, records[0].conversation.directory)
  assert.equal(kit.tuiRuns[2].resume.live, undefined)
  assert.equal(kit.tuiRuns[2].mcp, undefined)
})

test("AGY_BRIDGE_MAX_PROCS bounds active plus hot-idle, cools LRU while keeping its resumable directory, and rejects when all slots are active", async t => {
  const records = []
  let activeGate = null
  const kit = await createBridgeKit({
    env: { AGY_BRIDGE_MAX_PROCS: "2" },
    runTui: async (_file, args) => {
      if (activeGate) {
        activeGate.started()
        await Promise.race([activeGate.release.promise, waitAbort(args.signal)])
        if (args.signal.aborted) throw Object.assign(new Error("cancelled"), { statusCode: 499 })
      }
      return answerHot(kit, records, args)
    },
  })
  t.after(() => kit.dispose())

  const convA = { ...request, stream: false, messages: [{ role: "user", content: "Conv A" }] }
  const convB = { ...request, stream: false, messages: [{ role: "user", content: "Conv B" }] }
  const convC = { ...request, stream: false, messages: [{ role: "user", content: "Conv C" }] }

  const rA1 = await (await kit.request(convA)).json()
  const rB1 = await (await kit.request(convB)).json()
  const liveA = records[0].live
  const liveB = records[1].live
  assert.equal(liveA.handle.alive, true)
  assert.equal(liveB.handle.alive, true)

  // Hot-resuming Conv A uses its own slot (does not cool Conv B) and promotes A to MRU.
  const convA2 = after(convA, rA1, "Conv A turn 2")
  const rA2 = await (await kit.request(convA2)).json()
  assert.equal(kit.tuiRuns[2].resume.live, liveA.handle)
  assert.equal(liveA.closeCalls, 0)
  assert.equal(liveB.closeCalls, 0)

  // Starting Conv C fills slot 2 by cooling LRU Conv B while keeping Conv B's directory.
  const rC1 = await (await kit.request(convC)).json()
  assert.equal(rC1.stop_reason, "end_turn")
  assert.equal(liveB.closeCalls, 1)
  assert.equal(liveB.handle.alive, false)
  assert.equal(liveA.handle.alive, true, "MRU Conv A must stay hot")
  assert.ok(fsSync.existsSync(records[1].conversation.directory), "cooled Conv B directory must stay resumable")

  // Continuing Conv B cold-resumes its kept directory (cooling Conv A, now LRU).
  const convB2 = after(convB, rB1, "Conv B turn 2")
  const rB2 = await (await kit.request(convB2)).json()
  assert.equal(rB2.stop_reason, "end_turn")
  assert.equal(kit.tuiRuns[4].resume.directory, records[1].conversation.directory)
  assert.equal(kit.tuiRuns[4].resume.live, undefined)
  assert.equal(liveA.closeCalls, 1)

  // When 2 active turns hold both slots, a 3rd request receives 503.
  let startedCount = 0
  const bothStarted = deferred()
  activeGate = {
    release: deferred(),
    started() { if (++startedCount === 2) bothStarted.resolve() },
  }
  const p1 = kit.request({ ...request, stream: false, messages: [{ role: "user", content: "Active 1" }] })
  const p2 = kit.request({ ...request, stream: false, messages: [{ role: "user", content: "Active 2" }] })
  await bothStarted.promise
  assert.equal((await kit.request({ ...request, stream: false, messages: [{ role: "user", content: "Active 3" }] })).status, 503)
  activeGate.release.resolve()
  assert.equal((await p1).status, 200)
  assert.equal((await p2).status, 200)
  assert.ok(rA2.stop_reason === "end_turn")
})

test("in-flight close() serializes directory reuse, prevents double-close across concurrent waiters, and preserves pendingClose on abort", async t => {
  const closeGate = deferred()
  const records = []
  let activeStarts = 0
  let maxConcurrent = 0
  const kit = await createBridgeKit({
    env: { AGY_BRIDGE_MAX_PROCS: "1" },
    runTui: async (_file, args) => {
      activeStarts++
      maxConcurrent = Math.max(maxConcurrent, activeStarts)
      try {
        await delay(10)
        return answerHot(kit, records, args, () => ({ onClose: () => closeGate.promise }))
      } finally {
        activeStarts--
      }
    },
  })
  t.after(() => kit.dispose())

  const convA = { ...request, stream: false, messages: [{ role: "user", content: "Slow close A" }] }
  const rA1 = await (await kit.request(convA)).json()
  const liveA = records[0].live
  assert.equal(kit.tuiRuns.length, 1)

  // Request B triggers LRU cooling of Conv A; Request C arrives while close() is still pending.
  const reqB = kit.request({ ...request, stream: false, messages: [{ role: "user", content: "New B" }] })
  await tick()
  assert.equal(liveA.closeCalls, 1)
  assert.equal(kit.tuiRuns.length, 1, "B must wait for liveA.close() before launching")

  // Request A2 arrives to resume Conv A while liveA.close() is still pending, then cancels.
  const convA2 = after(convA, rA1, "Continue A")
  const ac = new AbortController()
  const reqA2Cancelled = kit.request(convA2, { signal: ac.signal })
  await tick()
  assert.equal(kit.tuiRuns.length, 1, "A2 must wait for liveA.close() before reusing Conv A directory")
  ac.abort()
  assert.equal((await reqA2Cancelled).status, 499)

  // Request A3 arrives for Conv A and must STILL wait for the preserved pendingClose.
  const reqA3 = kit.request(convA2)
  await tick()
  assert.equal(liveA.closeCalls, 1, "close() must never be invoked twice")
  assert.equal(kit.tuiRuns.length, 1, "no turn may launch while close() holds the single slot")

  // Release close(): B and A3 race cleanly without exceeding maxProcs=1.
  closeGate.resolve()
  const [resB, resA3] = await Promise.all([reqB, reqA3])
  assert.equal(liveA.closeCalls, 1)
  assert.equal(maxConcurrent, 1)
  assert.ok([resB.status, resA3.status].includes(200))
  // Whichever ran Conv A2 must have cold-resumed the original directory after close settled.
  const resumedRun = kit.tuiRuns.find(run => run.resume?.directory === records[0].conversation.directory)
  if (resA3.status === 200) {
    assert.ok(resumedRun)
    assert.equal(resumedRun.resume.live, undefined)
  }
})

test("AGY_BRIDGE_MAX_CONVERSATIONS=0 disables keeping/hot and LRU directory eviction waits for live.close() before deleting", async t => {
  // 1) AGY_BRIDGE_MAX_CONVERSATIONS=0
  const zeroKit = await createBridgeKit({
    env: { AGY_BRIDGE_MAX_CONVERSATIONS: "0" },
    runTui: async (_file, args) => {
      assert.equal(args.keep, false)
      assert.equal(args.hot, false)
      return { text: "ephemeral" }
    },
  })
  t.after(() => zeroKit.dispose())
  assert.equal((await zeroKit.request({ ...request, stream: false })).status, 200)
  assert.equal(zeroKit.tuiRuns.length, 1)

  // 2) AGY_BRIDGE_MAX_CONVERSATIONS=1: eviction waits for live.close() before removing directory.
  const closeGate = deferred()
  const records = []
  const capKit = await createBridgeKit({
    env: { AGY_BRIDGE_MAX_CONVERSATIONS: "1", AGY_BRIDGE_MAX_PROCS: "4" },
    runTui: async (_file, args) => answerHot(capKit, records, args, () => ({ onClose: () => closeGate.promise })),
  })
  t.after(() => capKit.dispose())

  assert.equal((await capKit.request({ ...request, stream: false, messages: [{ role: "user", content: "First" }] })).status, 200)
  const dir1 = records[0].conversation.directory
  const live1 = records[0].live
  assert.ok(fsSync.existsSync(dir1))

  assert.equal((await capKit.request({ ...request, stream: false, messages: [{ role: "user", content: "Second" }] })).status, 200)
  assert.equal(live1.closeCalls, 1)
  await delay(20)
  assert.ok(fsSync.existsSync(dir1), "evicted directory must not be deleted while live.close() is still pending")

  closeGate.resolve()
  assert.equal(await removed(dir1), true, "evicted directory must be deleted after live.close() settles")
})

test("idle exit, idle unhealthy live, and pre-launch runTui errors release slots and close handles cleanly", async t => {
  const records = []
  let mode = "ok"
  const kit = await createBridgeKit({
    env: { AGY_BRIDGE_MAX_PROCS: "1" },
    runTui: async (_file, args) => {
      if (mode === "throw-unclosed") {
        // Simulate runTui throwing before entering its try/finally (e.g. early abort/validation).
        throw Object.assign(new Error("pre-launch failure"), { statusCode: 502, noRetry: true })
      }
      return answerHot(kit, records, args)
    },
  })
  t.after(() => kit.dispose())

  // 1) Self-exiting idle live handle auto-detaches via live.closed and frees its slot without calling close().
  const convA = { ...request, stream: false, messages: [{ role: "user", content: "Crash idle A" }] }
  const rA = await (await kit.request(convA)).json()
  const liveA = records[0].live
  liveA.exitExternally()
  await tick()
  assert.equal(liveA.closeCalls, 0)

  // Resuming Conv A cold-resumes the kept directory (live already detached).
  const convA2 = after(convA, rA, "After idle crash")
  const rA2 = await (await kit.request(convA2)).json()
  assert.equal(kit.tuiRuns[1].resume.directory, records[0].conversation.directory)
  assert.equal(kit.tuiRuns[1].resume.live, undefined)

  // 2) Unhealthy idle live handle (alive=false, closed still pending, like idle error banner) is closed before resume.
  const liveA2 = records[1].live
  liveA2.markUnhealthy()
  const convA3 = after(convA2, rA2, "After idle error banner")
  const rA3 = await (await kit.request(convA3)).json()
  assert.equal(liveA2.closeCalls, 1)
  assert.equal(kit.tuiRuns[2].resume.live, undefined)

  // 3) Pre-launch throw inside runTui before runTui closes resume.live still closes resume.live and frees the slot.
  const liveA3 = records[2].live
  mode = "throw-unclosed"
  const convA4 = after(convA3, rA3, "Pre-launch failure")
  assert.equal((await kit.request(convA4)).status, 502)
  assert.equal(liveA3.closeCalls, 1)
  assert.equal(liveA3.handle.alive, false)

  // Slot is completely free for the next request under AGY_BRIDGE_MAX_PROCS=1.
  mode = "ok"
  assert.equal((await kit.request({ ...request, stream: false, messages: [{ role: "user", content: "Fresh after error" }] })).status, 200)
})

test("long input launches one runTui with inputSteps, cools prior live, gates tools before submitted, and never auto-replays partial/noRetry failures", async t => {
  const records = []
  const rejected = []
  let mode = "gate"
  let confirmed = false
  const kit = await createBridgeKit({
    runTui: async (_file, args) => {
      if (mode === "gate") {
        const reply = answerHot(kit, records, args)
        args.observer.phase("ready")
        rejected.push(await kit.control({
          token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "early.txt" },
        }))
        args.observer.submissionCheck(async () => {
          if (!confirmed) return false
          args.observer.phase("submitted")
          return true
        })
        rejected.push(await kit.control({
          token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "mid-steps.txt" },
        }))
        confirmed = true
        const call = await kit.control({
          token: args.mcp.token, kind: "call", name: args.mcp.tools[0].name, arguments: { path: "ready.txt" },
        })
        args.observer.submissionCheck(null)
        return { ...reply, text: `long:${call.result.content[0].text}` }
      }
      if (mode === "partial") {
        args.observer.phase("ready")
        throw Object.assign(new Error("cut mid-steps"), { statusCode: 502, phase: "submit", partialSubmission: true, noRetry: true })
      }
      if (mode === "noRetry") {
        throw Object.assign(new Error("non-retryable resume failure"), { statusCode: 502, phase: "ready", noRetry: true })
      }
      return answerHot(kit, records, args)
    },
  })
  t.after(() => kit.dispose())

  // Single runTui launch for >144 KiB prompt with inputSteps + tool gate.
  const large = `Header.\n${"line of long context payload\n".repeat(6000)}`
  const longBody = { ...baseBody(), stream: false, messages: [{ role: "user", content: large }] }
  const firstTool = await (await kit.request(longBody)).json()
  assert.equal(firstTool.stop_reason, "tool_use")
  assert.equal(kit.tuiRuns.length, 1, "long input must launch exactly one runTui")
  assert.ok(Array.isArray(kit.tuiRuns[0].inputSteps) && kit.tuiRuns[0].inputSteps.length > 0)
  assert.equal(rejected.length, 2)
  assert.deepEqual(rejected.map(item => item?.error?.code), [-32603, -32603])

  const longResultBody = {
    ...longBody,
    messages: [
      ...longBody.messages,
      { role: "assistant", content: firstTool.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: firstTool.content.at(-1).id, content: "ok" }] },
    ],
  }
  const firstDone = await (await kit.request(longResultBody)).json()
  assert.equal(firstDone.stop_reason, "end_turn")
  const live1 = records[0].live
  assert.equal(live1.handle.alive, true)

  // Long-input follow-up cools the prior live handle and never auto-replays on partialSubmission.
  mode = "partial"
  const partialFollowUp = after(longResultBody, firstDone, `More.\n${"extra payload line\n".repeat(9000)}`)
  const runsBeforePartial = kit.tuiRuns.length
  const partialRes = await kit.request(partialFollowUp)
  assert.equal(partialRes.status, 502)
  assert.equal(live1.closeCalls, 1)
  assert.equal(kit.tuiRuns.length, runsBeforePartial + 1, "partialSubmission must not auto-replay")

  // Normal resume failing with error.noRetry also throws directly without auto-replay.
  mode = "ok"
  const smallConv = { ...request, stream: false, messages: [{ role: "user", content: "Small seed" }] }
  const smallReply = await (await kit.request(smallConv)).json()
  mode = "noRetry"
  const runsBeforeNoRetry = kit.tuiRuns.length
  const noRetryRes = await kit.request(after(smallConv, smallReply, "Small follow-up"))
  assert.equal(noRetryRes.status, 502)
  assert.equal(kit.tuiRuns.length, runsBeforeNoRetry + 1, "noRetry resume failure must not auto-replay")
})

// Full-stack VM integration test: real index.mjs -> tui-routing -> tui-turn ->
// kept-conversations -> real tui.mjs -> tui-workspace -> tui-pty (no runTui mock).
test("full stack reuses PID across compatible turns, invalidates on tool/env/credential/permission/workdir/account changes, and kills hot PTY groups synchronously on exit", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-full-hot-"))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const homeA = path.join(tmp, "home-a")
  const homeB = path.join(tmp, "home-b")
  const agyPath = path.join(tmp, "fake-agy")
  await fs.mkdir(path.dirname(tokenFile(homeA)), { recursive: true })
  await fs.mkdir(path.dirname(tokenFile(homeB)), { recursive: true })
  await fs.writeFile(tokenFile(homeA), "oauth-v1")
  await fs.writeFile(tokenFile(homeB), "oauth-b1")
  await fs.writeFile(agyPath, "#!/bin/sh\n", { mode: 0o700 })

  const env = {
    PATH: path.join(tmp, "empty-bin"),
    HOME: homeA,
    USERPROFILE: homeA,
    LOCALAPPDATA: path.join(tmp, "localappdata"),
    XDG_STATE_HOME: path.join(tmp, "state"),
    AGY_PATH: agyPath,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_EVENTS: "0",
  }
  await fs.mkdir(env.PATH, { recursive: true })

  let nextPid = 51_000
  const spawns = []
  const killSignals = []
  const liveProcs = new Map()
  const createdDirs = new Set()
  const exitListeners = []
  let customAgentEnabled = true
  let controlHandler = null
  let listCount = 0

  function sendControlList(token) {
    if (!controlHandler) return
    const socket = new EventEmitter()
    socket.writable = true
    socket.setEncoding = () => socket
    socket.end = (_data, callback) => {
      if (!socket.writable) return
      socket.writable = false
      listCount++
      if (typeof callback === "function") setImmediate(callback)
      setImmediate(() => socket.emit("close"))
    }
    socket.destroy = () => socket.end()
    controlHandler(socket)
    socket.emit("data", JSON.stringify({ token, kind: "list" }) + "\n")
  }

  function parseScript(command) {
    const m = command.match(/>\s*'((?:[^']|'\\'')*)'\s*&&\s*exec\s+(.*)$/)
    assert.ok(m)
    const unquote = s => s.replaceAll("'\\''", "'")
    return {
      pidFile: unquote(m[1]),
      argv: [...m[2].matchAll(/'((?:[^']|'\\'')*)'/g)].map(item => unquote(item[1])),
    }
  }

  class FakeScriptChild extends EventEmitter {
    constructor(pid, agyPid, pidFile, argv, childEnv) {
      super()
      this.pid = pid
      this.agyPid = agyPid
      this.argv = argv
      this.env = childEnv
      this.stdin = new PassThrough()
      this.stdout = new PassThrough()
      this.closed = false
      this.inputBuffer = ""
      this.turns = 0
      liveProcs.set(agyPid, this)
      fsSync.writeFileSync(pidFile, String(agyPid))
      const convFlag = argv.indexOf("--conversation")
      this.conversationId = convFlag >= 0 ? argv[convFlag + 1] : CONV_ID
      this.brainDir = path.join(childEnv.HOME, ".gemini", "antigravity-cli", "brain")
      this.transcriptPath = transcriptFile(this.brainDir, this.conversationId)

      this.stdin.setEncoding("utf8").on("data", chunk => {
        if (this.closed) return
        this.inputBuffer += chunk
        const end = this.inputBuffer.indexOf("\x1b[201~\r")
        if (end < 0) return
        const raw = this.inputBuffer.slice(0, end)
        this.inputBuffer = this.inputBuffer.slice(end + "\x1b[201~\r".length)
        const prompt = raw.startsWith("\x1b[200~") ? raw.slice(6) : raw
        this.turns++
        fsSync.mkdirSync(path.dirname(this.transcriptPath), { recursive: true })
        fsSync.appendFileSync(this.transcriptPath, [
          row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }),
          row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: `pid:${this.agyPid}:turn:${this.turns}`, input_tokens: 4, output_tokens: 1, cache_read_tokens: 0 }),
        ].join("\n") + "\n")
      })

      setImmediate(() => {
        if (this.closed) return
        const mcpPath = path.join(childEnv.HOME, ".gemini", "config", "mcp_config.json")
        if (fsSync.existsSync(mcpPath)) {
          const cfg = JSON.parse(fsSync.readFileSync(mcpPath, "utf8"))
          const token = cfg?.mcpServers?.bridge?.env?.AGY_BRIDGE_TOKEN
          if (token) sendControlList(token)
        }
        this.stdout.write("\x1b[?2004h\x1b[90m? for shortcuts\x1b[m\r\n")
      })
    }

    exitNow(code = 0, signal = null) {
      if (this.closed) return
      this.closed = true
      liveProcs.delete(this.agyPid)
      this.stdin.end()
      this.stdout.end()
      setImmediate(() => this.emit("close", code, signal))
    }

    kill(signal = "SIGTERM") {
      killSignals.push({ target: this.pid, signal })
      this.exitNow(null, signal)
      return true
    }
  }

  class FakeModelsCommand extends EventEmitter {
    constructor() {
      super()
      this.stdout = new EventEmitter()
      this.stderr = new EventEmitter()
      setImmediate(() => {
        this.stdout.emit("data", "gemini-4-argon-high  Gemini 4 Argon (High)\n")
        this.emit("close", 0, null)
      })
    }
    kill() { return true }
  }

  const fakeProcess = new Proxy(process, {
    get(target, prop) {
      if (prop === "env") return env
      if (prop === "platform") return "linux"
      if (prop === "on" || prop === "once") {
        return (event, fn) => {
          if (event === "exit") exitListeners.push(fn)
          return fakeProcess
        }
      }
      if (prop === "off" || prop === "removeListener") {
        return (event, fn) => {
          if (event === "exit") {
            const i = exitListeners.indexOf(fn)
            if (i >= 0) exitListeners.splice(i, 1)
          }
          return fakeProcess
        }
      }
      if (prop === "kill") {
        return (pid, signal) => {
          killSignals.push({ target: pid, signal })
          const groupPid = pid < 0 ? -pid : pid
          const proc = liveProcs.get(groupPid)
          if (!proc || proc.closed) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
          if (signal !== 0) proc.exitNow(null, signal)
          return true
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  function synthetic(exports, identifier) {
    const names = Object.keys(exports).filter(name => /^[A-Za-z_$][\w$]*$/.test(name))
    return new vm.SyntheticModule(names, function init() {
      for (const name of names) this.setExport(name, exports[name])
    }, { identifier })
  }

  const fsPromisesOverride = {
    ...fs,
    async mkdtemp(prefix) {
      const created = await fs.mkdtemp(prefix)
      createdDirs.add(created)
      return created
    },
  }

  const overrides = {
    "node:child_process": {
      spawn(file, args = [], opts = {}) {
        if (file === "/usr/bin/script") {
          const { pidFile, argv } = parseScript(args[args.indexOf("-c") + 1])
          const proc = new FakeScriptChild(nextPid++, nextPid++, pidFile, argv, opts.env)
          spawns.push(proc)
          return proc
        }
        return new FakeModelsCommand()
      },
      execFile(_file, _args, opts, cb) {
        if (typeof opts === "function") cb = opts
        setImmediate(() => cb(Object.assign(new Error("missing"), { code: 44 }), "", ""))
      },
    },
    "node:fs/promises": fsPromisesOverride,
    "node:os": { homedir: () => env.HOME, tmpdir: () => tmp },
    "node:net": {
      createServer(handler) {
        controlHandler = handler
        return {
          once() { return this },
          listen(_port, _host, ready) { setImmediate(ready); return this },
          unref() { return this },
          close() {},
          address: () => ({ address: "127.0.0.1", port: 45998 }),
        }
      },
    },
  }

  const RUNTIME = "agy-full-hot:runtime"
  const PRELUDE = `import { process } from "${RUNTIME}";\n`
  const cache = new Map([[RUNTIME, synthetic({ process: fakeProcess }, RUNTIME)]])

  function moduleAt(key) {
    if (cache.has(key)) return cache.get(key)
    let mod
    if (key.startsWith("file:")) {
      mod = new vm.SourceTextModule(PRELUDE + fsSync.readFileSync(new URL(key), "utf8"), {
        identifier: key,
        initializeImportMeta(meta) { meta.url = key },
      })
    } else {
      const real = require(key)
      const exports = { ...real, ...overrides[key] }
      exports.default = overrides[key] ? { ...(real.default ?? real), ...overrides[key] } : (real.default ?? real)
      mod = synthetic(exports, key)
    }
    cache.set(key, mod)
    return mod
  }

  t.after(async () => {
    for (const proc of [...liveProcs.values()]) proc.exitNow(0)
    await delay(10)
    for (const dir of createdDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  })

  const root = moduleAt(INDEX_URL.href)
  await root.link((spec, ref) => moduleAt(spec.startsWith(".") ? new URL(spec, ref.identifier).href : spec))
  await root.evaluate()
  const plugin = await root.namespace.AntigravityBridgePlugin({
    magpie: { option: (p, k) => p === "agy-cli" && k === "custom_agent" ? customAgentEnabled : undefined },
  })
  const loader = await plugin.auth.loader()
  const post = (body, headers = {}) => loader.fetch(MESSAGES_URL, {
    method: "POST",
    headers: { "X-Magpie-Work-Dir": "/workspace/one", ...headers },
    body: JSON.stringify({ ...body, stream: false }),
  })

  // 1) Turn 1 + Turn 2 with identical tools/env/account/workdir/permission reuse the same PID and MCP token.
  const b1 = baseBody({ messages: [{ role: "user", content: "Turn one" }] })
  const m1 = await (await post(b1)).json()
  assert.equal(spawns.length, 1)
  assert.equal(listCount, 1, "cold launch must wait for and serve MCP tools/list")
  const pid1 = spawns[0].agyPid
  const mcpConfig1 = JSON.parse(await fs.readFile(path.join(spawns[0].env.HOME, ".gemini", "config", "mcp_config.json"), "utf8"))
  const token1 = mcpConfig1.mcpServers.bridge.env.AGY_BRIDGE_TOKEN

  const b2 = after(b1, m1, "Turn two")
  const m2 = await (await post(b2)).json()
  assert.equal(spawns.length, 1, "compatible follow-up must reuse the same live PID")
  assert.equal(listCount, 1, "hot reuse must not require a second MCP tools/list")
  assert.equal(m2.content[0].text, `pid:${pid1}:turn:2`)

  // 2) Changed tool description invalidates live and cold-resumes with a new PID.
  const b3 = { ...after(b2, m2, "Turn three"), tools: [{ ...b1.tools[0], description: "Changed description." }] }
  const m3 = await (await post(b3)).json()
  assert.equal(spawns.length, 2)
  assert.equal(listCount, 2, "cold resume with tools must wait for a fresh MCP tools/list")
  assert.equal(spawns[0].closed, true)
  const pid2 = spawns[1].agyPid
  assert.notEqual(pid2, pid1)
  const mcpConfig2 = JSON.parse(await fs.readFile(path.join(spawns[1].env.HOME, ".gemini", "config", "mcp_config.json"), "utf8"))
  assert.equal(mcpConfig2.mcpServers.bridge.env.AGY_BRIDGE_TOKEN, token1)

  // 3) Changed environment invalidates live and cold-resumes with a new PID.
  env.HTTP_PROXY = "http://127.0.0.1:8888"
  const b4 = after(b3, m3, "Turn four")
  const m4 = await (await post(b4)).json()
  assert.equal(spawns.length, 3)
  assert.equal(spawns[1].closed, true)

  // 4) Rotated credential file invalidates live and cold-resumes with a new PID.
  await fs.writeFile(tokenFile(homeA), "oauth-v2")
  const b5 = after(b4, m4, "Turn five")
  const m5 = await (await post(b5)).json()
  assert.equal(spawns.length, 4)
  assert.equal(spawns[2].closed, true)

  // 5) Changed workDir does not reuse the old live.
  const mWork = await (await post(after(b5, m5, "Other workdir"), { "X-Magpie-Work-Dir": "/workspace/two" })).json()
  assert.equal(spawns.length, 5)
  assert.ok(mWork.content[0].text.startsWith(`pid:${spawns[4].agyPid}:`))

  // 6) Changed permission mode (custom_agent) does not reuse the old live.
  customAgentEnabled = false
  const mPerm = await (await post(after(b5, m5, "Default agent"))).json()
  assert.equal(spawns.length, 6)
  assert.ok(mPerm.content[0].text.startsWith(`pid:${spawns[5].agyPid}:`))

  // 7) Changed account HOME does not reuse the old live.
  customAgentEnabled = true
  env.HOME = homeB
  env.USERPROFILE = homeB
  const mAcct = await (await post(after(b5, m5, "Account B"))).json()
  assert.equal(spawns.length, 7)
  assert.ok(mAcct.content[0].text.startsWith(`pid:${spawns[6].agyPid}:`))

  // 8) Synchronous exit handler closes hot handles through LiveSession.closeSync():
  //    - still-running PTYs receive -pid SIGKILL and lose their launch/ scratch dir
  //    - an idle PTY that already exited right before exit (still in keptConversations
  //      before closed microtasks drain) is NOT signaled again
  //    - earlier closed PIDs are NOT signaled again
  const alreadyExited = spawns[4]
  assert.equal(alreadyExited.closed, false)
  alreadyExited.closed = true
  liveProcs.delete(alreadyExited.agyPid)
  alreadyExited.stdin.end()
  alreadyExited.stdout.end()
  alreadyExited.emit("close", 0, null)

  assert.ok(liveProcs.size > 0)
  assert.equal(exitListeners.length, 1, "exactly one exit listener must be registered while live handles exist")
  const activeSpawnsBeforeExit = spawns.filter(proc => liveProcs.has(proc.agyPid))
  const alivePidsBeforeExit = activeSpawnsBeforeExit.map(proc => proc.agyPid)
  const signalsBeforeExit = killSignals.length
  const listenersSnapshot = [...exitListeners]
  exitListeners.length = 0
  for (const listener of listenersSnapshot) listener(0)

  assert.equal(liveProcs.size, 0, "synchronous exit cleanup must stop all remaining hot PTY processes via closeSync()")
  const exitSignals = killSignals.slice(signalsBeforeExit)
  for (const proc of activeSpawnsBeforeExit) {
    assert.ok(
      exitSignals.some(s => s.target === -proc.agyPid && s.signal === "SIGKILL"),
      `exit cleanup must signal still-running PTY process group -${proc.agyPid}`,
    )
    const rootDir = path.dirname(proc.env.HOME)
    assert.equal(fsSync.existsSync(path.join(rootDir, "launch")), false, "closeSync() must remove scratch dir synchronously")
    assert.equal(fsSync.existsSync(proc.env.HOME), true, "closeSync() must preserve resumable home dir")
  }
  assert.equal(
    exitSignals.some(s => s.target === -alreadyExited.agyPid || s.target === alreadyExited.pid),
    false,
    `exit cleanup must not signal already-exited PID ${alreadyExited.agyPid}`,
  )
  assert.equal(
    fsSync.existsSync(path.join(path.dirname(alreadyExited.env.HOME), "launch")),
    false,
    "closeSync() must still remove scratch dir for an already-exited idle PTY",
  )
  for (const dead of spawns.slice(0, 3)) {
    assert.equal(
      exitSignals.some(s => s.target === -dead.agyPid),
      false,
      `exit cleanup must not signal already-closed PID ${dead.agyPid}`,
    )
  }
  assert.ok(alivePidsBeforeExit.length >= 2)
})
