import { TuiReply } from "./tui-reply.mjs"
import { childEnv } from "./platform.mjs"
import { nativeSubmission } from "./native-submission.mjs"
import { UnsupportedContent, configuredTimeout, jsonError } from "./bridge-util.mjs"
import { normalizeTools } from "./schema-normalize.mjs"
import {
  extractToolResults,
  namedWorkDirectory,
  replayHistoryProblem,
  systemText,
  trailingMessages,
} from "./request-normalize.mjs"
import { continuationIds, conversationKey, pendingRecoveryKey, recoveryKey } from "./request-identity.mjs"
import { takeEndedCall } from "./tool-return.mjs"
import {
  closingLiveCount,
  coolConversation,
  coolExcessHot,
  coolLeastRecentlyUsedHot,
  dropConversation,
  hasClaimedLive,
  hotConversationCount,
  keepConversation,
  maxKeptConversations,
  takeConversation,
  waitClosingLive,
  waitWithSignal,
} from "./kept-conversations.mjs"
import {
  FORWARD_THINKING,
  TURN_TIMEOUT_MS,
  TuiTurn,
  evictDetached,
  liveProcessCount,
  logBridgeEvent,
  maxProcs,
  tuiCalls,
  tuiTurns,
} from "./tui-turn.mjs"

// replayCause names why a request that could have resumed a kept conversation
// replays its history instead.
export async function tuiResponse(agy, body, selection, init, identity, replayCause) {
  if (process.platform !== "linux") return jsonError(503, "agy bridge: the native terminal requires Linux and util-linux script")
  let resume, resumeKey, resumeToken = null, resumePendingClose = null, started = false
  try {
    const { signal } = init
    if (signal?.aborted) return jsonError(499, "agy bridge: the TUI turn was cancelled")
    const blocks = extractToolResults(body)
    const tools = normalizeTools(body)
    const workDir = namedWorkDirectory(body, init)
    const trailing = trailingMessages(body)
    const callIds = continuationIds(identity.scope, trailing, blocks)
    let held, cause = replayCause
    if (blocks.length) {
      if (replayHistoryProblem(body, blocks)) throw new UnsupportedContent("unmatched or incomplete tool results")
      held = blocks.map(block => tuiCalls.get(block.tool_use_id)).find(Boolean)
      if (held && !held.sameIdentity(identity)) {
        // Another session or account carries this history: serve it in its own
        // turn and leave the owner's turn waiting for the owner's result.
        held = undefined
        cause = "foreign_identity"
      }
    } else if (callIds.length) {
      held = tuiCalls.get(callIds[0])
      if (!held?.matchesPending(trailing.history, identity)) held = undefined
    }
    if (held) {
      if (held.handingOff || !held.abort.signal.aborted && held.busy()) {
        logBridgeEvent("reject", { turn: held.id, reason: "busy" })
        return jsonError(409, "agy bridge: the native TUI turn is already answering another request")
      }
      if (!held.abort.signal.aborted && blocks.length && held.acceptResult(body, blocks, identity, tools, workDir, selection)) {
        return await tuiReply(held, body, signal)
      }
      if (held.abort.signal.aborted && !held.pending) {
        await held.closed
        held = undefined
      }
    }
    if (blocks.length) cause ??= held ? "superseded" : callIds.map(takeEndedCall).find(Boolean) ?? "unknown_call"
    const retain = maxKeptConversations() > 0
    const keep = !replayCause && cause !== "foreign_identity" && retain
    const context = { identity, instructions: systemText(body), selection, workDir }
    const prepare = origin => nativeSubmission(body, trailing, workDir, origin)
    let submission
    if (held) {
      // decision: claim the recorded pending call after its terminal closes; not before
      // because the directory enters the cache only during shutdown (ADR-007).
      const key = keep && callIds.length === 1 && pendingRecoveryKey(context, trailing.history, callIds)
      const handoff = key && key === held.pending?.recoveryKey
      submission = prepare(handoff ? { recovery: "pending_result" } : null)
      // Claim before awaiting shutdown, including an already timed-out call:
      // a second waiter would otherwise miss the taken directory and execute a replay.
      if (handoff || !held.abort.signal.aborted) held.handingOff = true
      held.end(blocks.length ? "superseded" : "abandoned")
      await held.closed
      if (handoff) {
        resumeKey = key
        const taken = takeConversation(key, entry => entry.recovery === "pending_result")
        if (taken) ({ conversation: resume, token: resumeToken, pendingClose: resumePendingClose } = taken)
        else submission = undefined // No native record: render the full replay instead.
      }
    } else if (keep) {
      resumeKey = recoveryKey(context, body.messages, callIds)
      let taken = takeConversation(resumeKey, entry => entry.recovery === "retry")
      if (!taken && callIds.length === 1 && trailing.history.length) {
        resumeKey = pendingRecoveryKey(context, trailing.history, callIds)
        taken = takeConversation(resumeKey, entry => entry.recovery === "pending_result")
      }
      if (!taken && !blocks.length && trailing.history.length) {
        resumeKey = conversationKey(context, trailing.history)
        taken = takeConversation(resumeKey, entry => !entry.recovery)
      }
      if (taken) ({ conversation: resume, token: resumeToken, pendingClose: resumePendingClose } = taken)
    }
    const origin = resume ? { recovery: resume.recovery, resultNotRecorded: resume.resultNotRecorded } : null
    submission ??= prepare(origin)
    if (signal?.aborted) return jsonError(499, "agy bridge: the TUI turn was cancelled")

    // Wait for any in-flight close of an earlier live PID in this directory
    // before reusing the directory.
    if (resumePendingClose) {
      await waitWithSignal(resumePendingClose, signal)
      if (signal?.aborted) return jsonError(499, "agy bridge: the TUI turn was cancelled")
      resumePendingClose = null
    }

    const keepTurn = maxKeptConversations() > 0
    const hasInputSteps = Array.isArray(submission.inputSteps) && submission.inputSteps.length > 0
    if (resume?.live && (!keepTurn || hasInputSteps || !resume.live.alive || Boolean(tools.length) !== Boolean(resumeToken))) {
      const cooled = coolConversation(resume)
      resume = cooled.conversation
      resumeToken = null
      resumePendingClose = cooled.closePromise
      await waitWithSignal(cooled.closePromise, signal)
      if (signal?.aborted) return jsonError(499, "agy bridge: the TUI turn was cancelled")
      resumePendingClose = null
    }

    // Reusing or replacing an already-claimed live process keeps its own slot;
    // a cold start or cold resume needs a free slot within AGY_BRIDGE_MAX_PROCS.
    // Checked again after each cooling/wait/eviction, since a concurrent request
    // can take the freed slot.
    while (liveProcessCount() >= maxProcs() + (hasClaimedLive(resume?.live) ? 1 : 0)) {
      if (signal?.aborted) return jsonError(499, "agy bridge: the TUI turn was cancelled")
      if (await coolLeastRecentlyUsedHot(signal)) continue
      if (await waitClosingLive(signal)) continue
      if (await evictDetached()) continue
      logBridgeEvent("reject", {
        reason: "slots",
        turns: tuiTurns.size,
        hot: hotConversationCount(),
        closing: closingLiveCount(),
      })
      return jsonError(503, "agy bridge: all agy process slots are busy")
    }
    if (signal?.aborted) return jsonError(499, "agy bridge: the TUI turn was cancelled")

    const turn = new TuiTurn(tools, body, identity, workDir, selection, resume?.live ? resumeToken : null)
    started = true
    turn.start(agy, {
      ...submission,
      ...selection,
      keep: keepTurn,
      hot: keepTurn,
      resume,
      timeoutMs: configuredTimeout("AGY_BRIDGE_TURN_TIMEOUT_MS", TURN_TIMEOUT_MS),
      env: childEnv(),
    }, cause)
    if (!resume) return await tuiReply(turn, body, signal)
    try {
      return await tuiReply(turn, body, signal)
    } catch (error) {
      // Replay only when the attempted resume could not have recorded partial
      // or complete input. Partial multi-step input must never auto-replay.
      const partialLongInput = hasInputSteps && (
        turn.phases.ready_ms !== undefined ||
        turn.submissionCheckSeen ||
        error.phase === "submit" ||
        error.phase === "turn"
      )
      if (error.statusCode === 499 || error.noRetry || error.partialSubmission ||
          error.code === "tools_not_loaded" ||
          turn.retained || turn.phases.submitted_ms !== undefined || turn.calls > 0 || partialLongInput) {
        throw error
      }
      return await tuiResponse(agy, body, selection, init, identity, "resume_failed")
    }
  } catch (error) {
    return jsonError(error.statusCode ?? 502, error.message, error.code,
      { noRetry: error.statusCode === 400 || error.noRetry })
  } finally {
    // A request that ends before its turn starts leaves the conversation to the next one.
    if (resume && !started) {
      keepConversation(resumeKey, resume, {
        hot: Boolean(resume.live),
        token: resumeToken,
        pendingClose: resumePendingClose,
      })
      coolExcessHot(maxProcs() - tuiTurns.size)
    }
  }
}

function tuiReply(turn, body, signal) {
  const reply = new TuiReply(body, FORWARD_THINKING, () => {
    // A client can cancel unread SSE frames after another request took over.
    if (turn.requestBody === body) turn.end("client_cancelled")
  })
  // decision: keep the single terminal waiter attached through the response;
  // not queue snapshots in next() because finish() discards unclaimed events.
  if (body.stream !== false) turn.delta = (type, value) => reply.append(type, value)
  tuiMessage(turn, body, signal, reply).then(() => reply.finish(), error => reply.fail(error))
  return reply.ready.promise
}

async function tuiMessage(turn, body, signal, reply) {
  const { call, result = {}, error } = await turn.next(signal)
  let conversation = result.conversation
  try {
    if (error) throw error
    if (call) await turn.usageThrough(call.ordinal)
    if (signal?.aborted || reply.cancelled) {
      turn.end("client_cancelled")
      throw Object.assign(new Error("agy bridge: the TUI turn was cancelled"), { statusCode: 499 })
    }
    // The turn ended while this call waited for its usage row; its MCP request is gone.
    if (call && turn.ended) throw turn.ended.error ?? Object.assign(new Error("agy bridge: the native TUI turn ended"), { statusCode: 502 })
    const output = call ? turn.toolOutput.get(call.ordinal) : result
    if (call) turn.toolOutput.delete(call.ordinal)
    const content = reply.complete(output, call?.block, turn.takeUsage(call ? turn.usage : result))
    if (call) turn.expose(call, body, content)
    // The client's next prompt follows this reply.
    if (conversation) {
      keepConversation(
        conversationKey(turn, [...body.messages, { role: "assistant", content }]),
        conversation,
        { hot: true, token: turn.hotToken },
      )
      conversation = undefined
      coolExcessHot(maxProcs() - tuiTurns.size)
    }
  } finally {
    turn.delta = undefined
    turn.reading = false
    if (conversation) dropConversation(conversation)
  }
}
