import { randomBytes } from "node:crypto"
import { fitTools } from "./tool-budget.mjs"
import { runTui } from "./tui.mjs"
import { configuredTimeout, positiveTimeout, stableJSON, tokenCount } from "./bridge-util.mjs"
import {
  extractToolResults,
  lastAssistantCalls,
  resultHasImage,
  systemText,
  toolResult,
  trailingMessages,
} from "./request-normalize.mjs"
import {
  continuationIds,
  historyKey,
  pendingRecoveryKey,
  recoveryKey,
  sameInstructions,
  stripToolUseInputs,
} from "./request-identity.mjs"
import {
  ensureControlServer,
  inspectToolTurn,
  registerControlSession,
  rememberEndedCall,
  unregisterControlSession,
} from "./tool-return.mjs"
import {
  claimLive,
  coolConversation,
  dropConversation,
  keepConversation,
  managedLiveCount,
  releaseClaimedLive,
} from "./kept-conversations.mjs"

// AGY process slots cover active turns, hot-idle instances, and instances
// whose native process is still closing.
export function maxProcs() {
  return positiveTimeout(process.env.AGY_BRIDGE_MAX_PROCS, 16)
}
// Longest time a turn may go without transcript or planner progress, excluding
// time spent waiting for a client tool result.
export const TURN_TIMEOUT_MS = positiveTimeout(process.env.AGY_BRIDGE_TURN_TIMEOUT_MS, 5 * 60 * 1000)
// Longest time a native turn waits for one client tool result.
const TOOL_TIMEOUT_MS = 30 * 60 * 1000
// Under slot pressure, a turn whose client has held a tool call this long gives up its slot.
const EVICT_WAIT_MS = 30_000
// A tool_use response waits this long for the transcript row of its planner step.
const USAGE_SYNC_MS = 1000
export const FORWARD_THINKING = process.env.AGY_BRIDGE_THINKING !== "0"

export const tuiTurns = new Set()
export const tuiCalls = new Map()

export function liveProcessCount() {
  return tuiTurns.size + managedLiveCount()
}

// Bounded stderr events. Native error detail is opt-in; routine events do not carry request bodies.
const EVENT_WINDOW_MS = 60_000
const EVENT_MAX_PER_WINDOW = 30
const events = { windowStart: 0, count: 0, suppressed: 0 }

export function logBridgeEvent(action, fields) {
  if (process.env.AGY_BRIDGE_EVENTS === "0") return
  const now = Date.now()
  if (now - events.windowStart >= EVENT_WINDOW_MS) {
    events.windowStart = now
    events.count = 0
  }
  if (events.count >= EVENT_MAX_PER_WINDOW) {
    events.suppressed++
    return
  }
  events.count++
  const row = { event: "agy_bridge_tui", ts: now, action, ...fields }
  if (events.suppressed) {
    row.suppressed = events.suppressed
    events.suppressed = 0
  }
  try { process.stderr.write("[agy-bridge] " + JSON.stringify(row) + "\n") } catch {}
}

function zeroUsage() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 0, toolCalls: 0 }
}

// One native turn can outlive several HTTP responses. Its MCP callback blocks
// until the client next attaches and returns the corresponding result.
export class TuiTurn {
  constructor(tools, body, identity, workDir, selection, token = null) {
    this.tools = tools
    this.requestBody = body
    this.workDir = workDir
    this.token = typeof token === "string" && token ? token : randomBytes(24).toString("hex")
    this.hotToken = this.tools.length ? this.token : null
    this.id = randomBytes(4).toString("hex")
    this.identity = identity
    this.instructions = systemText(body)
    this.selection = selection
    this.abort = new AbortController()
    this.events = []
    this.waiter = null
    this.reading = false
    this.sockets = new Set()
    this.pending = null
    this.callIds = new Set()
    this.returnedTools = new Map()
    this.calls = 0
    this.startedAt = Date.now()
    this.phases = {}
    this.usage = zeroUsage()
    this.reported = zeroUsage()
    this.usageWaiters = new Set()
    this.toolOutput = new Map()
    this.checkSubmitted = null
    this.submissionCheckSeen = false
    this.gateToolsUntilSubmitted = false
    this.hasInputSteps = false
    this.fittedTools = null
    this.toolsListedAt = null
    this.onToolsListed = null
  }

  // Ends the native turn once; the first reason is the one reported.
  end(reason) {
    if (this.abort.signal.aborted) return
    this.reason = reason
    this.abort.abort()
  }

  listTools() {
    this.fittedTools ??= fitTools(this.tools.map(tool => ({ ...tool, _meta: { "antigravity/alwaysLoad": true } })))
    return this.fittedTools
  }

  resetToolsListed() {
    this.toolsListedAt = null
  }

  markToolsListed() {
    if (this.abort.signal.aborted || this.ended) return
    this.toolsListedAt = performance.now()
    this.phases.tools_ms ??= Date.now() - this.startedAt
    this.onToolsListed?.()
  }

  async acceptMcpCall({ name, arguments: input }, socket) {
    const tool = this.tools.find(tool => tool.name === name)
    if (this.abort.signal.aborted || this.ended || !tool) throw new Error("agy bridge: no such client tool in this native turn")
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("agy bridge: invalid tool arguments")
    // decision: reject recovery, hot-rebound MCP, and multi-step long-input
    // tool calls until the transcript confirms the new USER_INPUT (refreshing
    // on demand before the poll wakes), and never allow calls while
    // checkSubmitted is unattached; not gate only on PTY ready (exposes
    // pre-submission or stale calls) or only on polled submitted_ms (rejects a
    // fast new call arriving between polls). MCP tools/call carries no turn
    // ID, so unproven pre-submission calls are refused; revisit when AGY tags
    // MCP calls with a turn or input identifier.
    if (this.gateToolsUntilSubmitted && this.phases.submitted_ms === undefined) {
      const rejectMessage = "agy bridge: the native TUI has not confirmed the new request"
      const checkSubmitted = this.checkSubmitted
      if (!checkSubmitted) throw new Error(rejectMessage)
      let confirmed = false
      try {
        confirmed = Boolean(await checkSubmitted())
      } catch {
        confirmed = false
      }
      if (!socket.writable) return
      if (this.abort.signal.aborted || this.ended) throw new Error("agy bridge: no such client tool in this native turn")
      if (!confirmed) throw new Error(rejectMessage)
    }
    // AGY consumes its internal toolSummary instead of forwarding it to MCP.
    const args = name === "run_command" && tool.inputSchema?.properties?.toolSummary && !Object.hasOwn(input, "toolSummary")
      ? { ...input, toolSummary: "Run command" }
      : input
    const block = { type: "tool_use", id: `toolu_${randomBytes(12).toString("hex")}`, name, input: args }
    this.sockets.add(socket)
    socket.once("close", () => {
      if (this.sockets.delete(socket)) this.end("mcp_closed")
    })
    this.calls++
    clearTimeout(this.toolTimer)
    this.toolTimer = setTimeout(() => this.end("tool_timeout"),
      configuredTimeout("AGY_BRIDGE_TOOL_TIMEOUT_MS", TOOL_TIMEOUT_MS))
    this.toolTimer.unref?.()
    this.push({ call: { name, block, socket, ordinal: this.calls } })
  }

  // AGY is blocked on a client tool call while the bridge holds its MCP request.
  waiting() {
    return this.sockets.size > 0
  }

  // How long the client has held the pending call with no request reading
  // this turn, or -1.
  detachedFor(now) {
    return this.pending && !this.busy() ? now - this.exposedAt : -1
  }

  progress(usage) {
    this.usage = usage
    for (const waiter of this.usageWaiters) waiter()
  }

  // AGY writes a planner row before it sends that row's calls to MCP, but the
  // transcript is polled. Wait briefly so a tool_use response carries its step.
  async usageThrough(ordinal) {
    // MCP can win the race with even the first USER_INPUT poll on a cold turn.
    if (this.usage.toolCalls >= ordinal) return
    let done
    const reached = new Promise(resolve => { done = resolve })
    const waiter = () => { if (this.usage.toolCalls >= ordinal) done() }
    const timer = setTimeout(done, USAGE_SYNC_MS)
    this.usageWaiters.add(waiter)
    this.abort.signal.addEventListener("abort", done, { once: true })
    try { await reached } finally {
      clearTimeout(timer)
      this.usageWaiters.delete(waiter)
      this.abort.signal.removeEventListener("abort", done)
    }
  }

  // decision: report the tokens of the native steps since the previous
  // response; not the last step's tokens because a response can follow several
  // steps and every step is billed. A response with no new step reports zero.
  takeUsage(totals = this.usage) {
    const delta = {}
    for (const key of ["inputTokens", "outputTokens", "cacheReadTokens"]) {
      delta[key] = Math.max(0, tokenCount(totals[key]) - this.reported[key])
      this.reported[key] += delta[key]
    }
    return delta
  }

  push(event) {
    if (this.waiter) {
      const resolve = this.waiter
      this.waiter = null
      resolve(event)
    } else {
      this.events.push(event)
    }
  }

  start(agy, options, cause) {
    tuiTurns.add(this)
    if (options.resume?.live) releaseClaimedLive(options.resume.live)
    this.hasInputSteps = Array.isArray(options.inputSteps) && options.inputSteps.length > 0
    this.gateToolsUntilSubmitted = Boolean(options.resume?.recovery || options.resume?.live || this.hasInputSteps)
    this.checkSubmitted = null
    this.submissionCheckSeen = false
    logBridgeEvent("turn_start", {
      turn: this.id,
      model: options.model.slice(0, 128),
      ...(options.effort ? { effort: options.effort } : {}),
      ...(options.agent ? { agent: options.agent } : {}),
      tools: this.tools.length,
      images: options.parts ? options.parts.length - 1 : 0,
      ...(!options.resume && cause ? { replay: cause } : {}),
      ...(options.resume ? { resumed: options.resume.inputs } : {}),
      ...(options.resume?.live ? { hot: true } : {}),
      ...(this.hasInputSteps ? { input_steps: options.inputSteps.length } : {}),
    })
    this.closed = (async () => {
      let event
      try {
        const signal = this.abort.signal
        const port = this.tools.length ? await ensureControlServer() : null
        const mcp = this.tools.length ? { tools: this.tools, port, token: this.token } : undefined
        if (mcp) registerControlSession(this.token, this)
        const turn = this
        const result = await runTui(agy, {
          ...options,
          signal,
          mcp,
          observer: {
            waiting: () => this.waiting(),
            progress: usage => this.progress(usage),
            get delta() { return turn.delta },
            toolOutput: (ordinal, output) => this.toolOutput.set(ordinal, output),
            toolReturned: ordinal => this.returnedTools.get(ordinal),
            toolRecorded: ordinal => { this.returnedTools.get(ordinal).recorded = true },
            phase: name => { this.phases[`${name}_ms`] = Date.now() - this.startedAt },
            submissionCheck: check => {
              if (check) this.submissionCheckSeen = true
              this.checkSubmitted = check
            },
            ...(mcp ? {
              prepareTools: () => { this.listTools() },
              resetToolsListed: () => this.resetToolsListed(),
              toolsListedAt: () => this.toolsListedAt,
              watchToolsListed: fn => { this.onToolsListed = fn },
              experimentsReady: () => { this.phases.experiments_ms ??= Date.now() - this.startedAt },
            } : {}),
          },
        })
        event = { result }
      } catch (error) {
        const continued = error.conversation
        const canKeep = Boolean(
          continued &&
          options.keep &&
          !error.partialSubmission &&
          error.code !== "tools_not_loaded" &&
          (!this.hasInputSteps || this.phases.submitted_ms !== undefined),
        )
        let pendingClose = null
        if (options.resume?.live && options.resume.live !== continued?.live && options.resume.live.alive) {
          if (continued?.directory === options.resume.directory) {
            pendingClose = coolConversation(options.resume).closePromise
          } else {
            dropConversation(options.resume)
          }
        }
        if (canKeep) this.keepInterrupted(continued, pendingClose)
        else if (continued) dropConversation(continued, pendingClose)
        event = { error: this.endError(error) }
      } finally {
        this.onToolsListed = null
        unregisterControlSession(this.token)
        clearTimeout(this.toolTimer)
        for (const socket of this.sockets) socket.destroy()
        this.sockets.clear()
        const completedLive = event?.result?.conversation?.live
        if (completedLive) claimLive(completedLive)
        tuiTurns.delete(this)
        this.finish(event)
      }
    })()
  }

  keepInterrupted(conversation, pendingClose = null) {
    const callKey = this.pending?.recoveryKey
    const key = callKey ?? recoveryKey(this, this.requestBody.messages,
      continuationIds(this.identity.scope, trailingMessages(this.requestBody), extractToolResults(this.requestBody)))
    const resultNotRecorded = Boolean(this.lastReturnedTool && !this.lastReturnedTool.recorded)
    keepConversation(key, { ...conversation, recovery: callKey ? "pending_result" : "retry", resultNotRecorded }, { pendingClose })
    this.retained = true
  }

  // A turn the bridge ended reports why, not the cancellation it caused.
  endError(error) {
    if (error?.statusCode !== 499) return error
    const ended = {
      tool_timeout: ["the client did not return the tool result in time", 504],
      mcp_closed: ["the native TUI closed its tool call", 502],
      evicted: ["the native TUI turn gave up its slot while waiting for a tool result", 503],
    }[this.reason]
    return ended
      ? Object.assign(new Error(`agy bridge: ${ended[0]}`), {
          statusCode: ended[1],
          phase: error.phase,
          nativeError: error.nativeError,
          ...(error.noRetry ? { noRetry: true } : {}),
          ...(error.partialSubmission ? { partialSubmission: true } : {}),
        })
      : error
  }

  // decision: give the end of a turn to the request still reading it; not
  // queue it for a request that may never come because a client holding a
  // tool call returns the result later, which can resume the kept conversation.
  finish(event) {
    const { error } = event
    const status = error ? error.statusCode ?? 502 : 200
    const pending = this.pending
    this.ended = event
    for (const id of this.callIds) tuiCalls.delete(id)
    this.pending = null
    this.unwatchSignal?.()
    const reason = this.reason ?? (error ? "failed" : "completed")
    logBridgeEvent("turn_end", { turn: this.id, reason, status, ...(error?.code ? { code: error.code } : {}),
      ...(error?.phase ? { phase: error.phase } : {}),
      ms: Date.now() - this.startedAt, calls: this.calls, steps: this.usage.steps, ...this.phases,
      ...(error?.detail ? { pty: error.detail } : {}), ...(error?.transcript ? { transcript: error.transcript } : {}),
      ...(this.retained ? { retained: true } : {}),
      ...(process.env.AGY_BRIDGE_NATIVE_ERRORS === "1" && error?.nativeError ? { native_error: error.nativeError } : {}),
      ...(this.reading ? {} : { unread: true }) })
    // An exposed call's result still comes back later, whether or not its response is still being built.
    if (pending) rememberEndedCall(pending.block.id, `${reason}:${status}`)
    if (!this.waiter) {
      // A reply no request reads is one the client cannot continue from.
      if (event.result?.conversation) dropConversation(event.result.conversation)
      return
    }
    this.events.length = 0
    this.push(event)
  }

  next(signal) {
    this.reading = true
    this.unwatchSignal?.()
    const cancel = () => this.end("client_cancelled")
    if (signal?.aborted) cancel()
    else if (signal) {
      signal.addEventListener("abort", cancel, { once: true })
      this.unwatchSignal = () => signal.removeEventListener("abort", cancel)
    }
    return this.events.length ? Promise.resolve(this.events.shift()) : new Promise(resolve => { this.waiter = resolve })
  }

  // A request is reading this turn, from next() until its response is built.
  busy() {
    return this.reading === true
  }

  sameIdentity(identity) {
    return this.identity.home === identity.home && this.identity.scope === identity.scope
  }

  expose(call, body, content) {
    const history = trailingMessages(body).history
    const tail = body.messages.slice(history.length)
    call.history = historyKey([...history, ...tail])
    call.assistant = historyKey(stripToolUseInputs([{ role: "assistant", content }]))
    call.recoveryKey = pendingRecoveryKey(this, [...body.messages, { role: "assistant", content }], [call.block.id])
    this.pending = call
    this.exposedAt = Date.now()
    // Every call stays mapped to its turn until the turn ends, so a repeated
    // result is recognized as this turn's rather than as a lost one.
    this.callIds.add(call.block.id)
    tuiCalls.set(call.block.id, this)
  }

  matchesPending(history, identity) {
    const call = this.pending
    const shown = lastAssistantCalls(history)
    if (!call || shown.length !== 1 || shown[0].id !== call.block.id ||
      shown[0].name !== call.name || !this.sameIdentity(identity)) return false
    let split = history.length
    while (split > 0 && history[split - 1].role === "assistant") split--
    // Claude Code can normalize the input of the matched client tool, such as Edit.replace_all.
    return call.history === historyKey(history.slice(0, split)) &&
      call.assistant === historyKey(stripToolUseInputs(history.slice(split)))
  }

  // Returns true once the result reaches the waiting MCP call. False means the
  // request no longer continues this turn as shown and needs a new native turn.
  acceptResult(body, blocks, identity, tools, workDir, selection) {
    const call = this.pending
    if (!call || blocks.length !== 1 || call.block.id !== blocks[0].tool_use_id ||
      !this.matchesPending(trailingMessages(body).history, identity)) return false
    const { results, userSteered } = inspectToolTurn([{ block: blocks[0], call, result: toolResult(blocks[0]) }], body)
    // A changed catalog or a new instruction needs a new native turn, not an edit to an MCP result.
    if (userSteered || this.workDir !== workDir || this.selection.model !== selection.model ||
      this.selection.effort !== selection.effort || (this.selection.agent ?? null) !== (selection.agent ?? null) ||
      !sameInstructions(this.instructions, systemText(body)) ||
      stableJSON(this.tools) !== stableJSON(tools) || results.some(({ result }) => resultHasImage(result))) return false
    this.requestBody = body
    const returned = { isError: results[0].result.isError, recorded: false }
    this.returnedTools.set(call.ordinal, returned)
    this.lastReturnedTool = returned
    this.pending = null
    clearTimeout(this.toolTimer)
    this.sockets.delete(call.socket)
    call.socket.end(JSON.stringify({ result: results[0].result }) + "\n")
    return true
  }
}

// Under slot pressure, end the turn whose client has held its tool call the
// longest once that exceeds EVICT_WAIT_MS. The client's late result can still resume it.
// Returns whether a turn gave up its slot.
export async function evictDetached() {
  const now = Date.now()
  let oldest
  let longest = EVICT_WAIT_MS
  for (const turn of tuiTurns) {
    const detached = turn.detachedFor(now)
    if (detached >= longest) {
      oldest = turn
      longest = detached
    }
  }
  if (!oldest) return false
  logBridgeEvent("evict", { turn: oldest.id, detached_ms: longest })
  oldest.end("evicted")
  await oldest.closed
  return true
}
