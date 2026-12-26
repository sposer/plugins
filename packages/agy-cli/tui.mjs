import fsSync from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { configuredTimeout } from "./bridge-util.mjs"
import { stageInputSteps } from "./input-steps.mjs"
import { parseTuiInput, prepareTuiInput } from "./tui-input.mjs"
import { plannerProgress, POLL_MS } from "./tui-progress.mjs"
import { TuiPty } from "./tui-pty.mjs"
import { assertTranscriptExists, Transcript } from "./tui-transcript.mjs"
import {
  bridgeModelName,
  bridgeToolNames,
  clearStagedClipboard,
  CUSTOM_AGENT,
  hotClipboardEnv,
  hotSessionKey,
  TuiWorkspace,
  workspaceBrain,
} from "./tui-workspace.mjs"

// AGY 1.5.18 measured under a second to readiness and to the submitted row.
// These bounds only end a terminal that never gets there.
const READY_TIMEOUT = 30_000
const SUBMIT_TIMEOUT = 30_000
// How long a cold launch with client tools waits after PTY readiness for AGY
// to finish MCP tools/list and post-login experiment refresh before failing
// instead of submitting a toolless turn.
const TOOL_LIST_TIMEOUT = 20_000
// AGY 1.5.25 finishes registering a 96-tool (~51 KB) tools/list response and
// opening its post-login experiment gate asynchronously after the corresponding
// signal (~30-40ms observed for tools/list; 0-40ms still raced). Measuring from
// the latest readiness timestamp keeps extra latency at 0ms when both finish
// before PTY readiness.
const TOOL_LIST_SETTLE_MS = 200
const INITIAL_PTY_DETAIL = { chars: 0, pasteMode: false, deviceQueries: 0 }
const liveSessions = new WeakMap()

function tuiError(message, statusCode = 502) {
  return Object.assign(new Error(`agy bridge: ${message}`), { statusCode })
}

function cancelled() {
  return Object.assign(tuiError("the TUI turn was cancelled", 499), { name: "AbortError" })
}

function normalizeInputSteps(inputSteps) {
  if (inputSteps === undefined || inputSteps === null) return []
  if (!Array.isArray(inputSteps) || inputSteps.some(step => typeof step !== "string" || !step)) {
    throw tuiError("invalid TUI input steps", 400)
  }
  return inputSteps
}

class LiveSession {
  #resolveClosed

  constructor({ pty, pid, directory, conversationId, inputs, scratch, clipRoot, sessionKey, transcriptOffset }) {
    this.pty = pty
    this.pid = pid
    this.directory = directory
    this.conversationId = conversationId
    this.inputs = inputs
    this.scratch = scratch
    this.clipRoot = clipRoot
    this.sessionKey = sessionKey
    this.transcriptOffset = transcriptOffset
    this.busy = false
    this.detached = false
    this.closing = null
    this.closedPromise = new Promise(resolve => { this.#resolveClosed = resolve })
    const session = this
    this.handle = Object.freeze({
      get pid() { return session.pid },
      get alive() { return !session.detached && !session.closing && session.pty.alive },
      get closed() { return session.closedPromise },
      close: () => session.close(),
      closeSync: () => session.closeSync(),
    })
    liveSessions.set(this.handle, this)
  }

  markClosed() {
    this.detached = true
    this.busy = false
    this.#resolveClosed()
  }

  handleIdleExit() {
    if (!this.busy && !this.closing) void this.close()
  }

  closeSync() {
    this.detached = true
    this.pty.stopSync()
    if (!this.busy) {
      try { fsSync.rmSync(this.scratch, { force: true, recursive: true }) } catch {}
    }
    this.#resolveClosed()
  }

  close() {
    if (this.closing) return this.closing
    this.detached = true
    this.closing = (async () => {
      try {
        await this.pty.stop()
      } finally {
        if (!this.busy) {
          await fs.rm(this.scratch, { force: true, recursive: true }).catch(() => {})
        }
        this.#resolveClosed()
      }
    })()
    return this.closing
  }
}

// timeoutMs bounds a submitted turn's silence between transcript entries or
// planner updates. Startup has shorter bounds. observer.waiting() is true while the
// bridge holds one of this turn's tool calls for the client, which is not a
// lack of progress. observer.progress receives the turn's token totals and call
// count after new rows, observer.phase the "ready" and "submitted" milestones,
// and observer.submissionCheck an on-demand transcript check after paste.
// keep leaves the private directory of a recorded turn in place on success
// or failure; the caller owns the returned conversation. hot, only together
// with keep and a completed turn, leaves the live PTY running as
// conversation.live so a compatible hot resume sends the next turn directly.
// resume takes a kept conversation back and continues it with this turn.
export async function runTui(agyPath, {
  prompt, parts, model, effort, agent = CUSTOM_AGENT, signal, timeoutMs = 120_000,
  toolListTimeoutMs = configuredTimeout("AGY_BRIDGE_TOOL_LIST_WAIT_MS", TOOL_LIST_TIMEOUT),
  toolListSettleMs = TOOL_LIST_SETTLE_MS,
  env = {}, mcp, observer = {}, keep = false, hot = false, resume, inputSteps,
}) {
  if (signal?.aborted) throw cancelled()
  if (process.platform !== "linux") throw tuiError("TUI mode requires Linux and util-linux script", 503)
  if (typeof model !== "string" || !model || typeof agyPath !== "string" || !agyPath) {
    throw tuiError("TUI mode requires an agy executable and model", 400)
  }
  if (agent !== undefined && agent !== null && typeof agent !== "string") {
    throw tuiError("invalid TUI agent name", 400)
  }
  const agentName = agent || null
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw tuiError("invalid TUI timeout", 400)
  if (!Number.isFinite(toolListTimeoutMs) || toolListTimeoutMs < 0) throw tuiError("invalid TUI tool list timeout", 400)
  if (!Number.isFinite(toolListSettleMs) || toolListSettleMs < 0) throw tuiError("invalid TUI tool list settle delay", 400)
  const steps = normalizeInputSteps(inputSteps)
  const hasInputSteps = steps.length > 0
  const toolNames = bridgeToolNames(mcp)
  const waitTools = toolNames.length > 0 && typeof observer.toolsListedAt === "function"
  let toolsSatisfied = !waitTools
  const allowedToolCalls = new Set(toolNames.map(bridgeModelName))
  const parsedInput = parseTuiInput(prompt, parts)
  const incomingLive = resume?.live ? liveSessions.get(resume.live) : undefined
  if (incomingLive?.busy) throw tuiError("the live native TUI process is already busy", 409)
  const workspace = new TuiWorkspace(resume)
  let pty, kept, transcript, activeLive, keepLive = false
  const describe = live => {
    const ptyErrors = pty?.knownErrors()
    return {
      directory: workspace.root,
      id: transcript.id,
      inputs: transcript.inputs,
      ...(ptyErrors ? { ptyErrors } : {}),
      ...(live ? { live } : {}),
    }
  }
  let woken = false
  let wakeSleep
  const nudge = () => {
    wakeSleep?.abort()
    wakeSleep = undefined
  }
  const abort = () => {
    woken = true
    nudge()
  }
  signal?.addEventListener("abort", abort, { once: true })
  let phase = "ready"
  let submittedNotified = false
  const markSubmitted = () => {
    if (submittedNotified || !transcript?.submitted) return false
    submittedNotified = true
    observer.phase?.("submitted")
    phase = "turn"
    return true
  }
  const confirmSubmitted = async () => {
    if (!transcript || signal?.aborted || pty?.turnFailure || pty?.problem) return false
    try {
      await transcript.read()
    } catch {
      nudge()
      return false
    }
    if (!transcript.submitted) return false
    if (markSubmitted()) nudge()
    return true
  }
  let deadline
  const limit = ms => { deadline = performance.now() + ms }
  const expired = () => {
    if (phase === "tools") {
      const waitingExperiments =
        toolsSatisfied &&
        (pty?.needsExperimentsRefresh || (pty?.experimentsRefreshedAt ?? -Infinity) >= deadline)
      const count = `${toolNames.length} client tool${toolNames.length === 1 ? "" : "s"}`
      const message = waitingExperiments
        ? `the native TUI did not finish refreshing experiments to enable the request's ${count}`
        : `the native TUI did not load the request's ${count}`
      return Object.assign(
        tuiError(message, 502),
        { code: "tools_not_loaded", detail: pty?.detail() ?? { ...INITIAL_PTY_DETAIL } },
      )
    }
    return Object.assign(tuiError({
      ready: "the native TUI did not become ready",
      submit: "the native TUI did not accept the prompt",
      turn: "the native TUI turn made no progress",
    }[phase], 504), phase === "ready" ? { detail: pty?.detail() ?? { ...INITIAL_PTY_DETAIL } } : {})
  }
  const check = () => {
    if (signal?.aborted) throw cancelled()
    if (pty?.turnFailure) throw pty.turnFailure
    if (pty?.problem) throw pty.problem
    if (performance.now() >= deadline) throw expired()
  }
  const sleep = async ms => {
    if (woken) return
    const wait = new AbortController()
    wakeSleep = wait
    try { await delay(Math.max(0, Math.min(ms, deadline - performance.now())), undefined, { signal: wait.signal }) }
    catch (err) { if (err.name !== "AbortError") throw err }
    finally { if (wakeSleep === wait) wakeSleep = undefined }
  }
  const pause = async ms => {
    await sleep(ms)
    check()
  }
  limit(Math.min(READY_TIMEOUT, timeoutMs))
  try {
    let reused = false
    let brain, scratch, clipRoot, coldSessionKey, input, effectiveResume = resume
    // decision: fall back to cold resume whenever inputSteps are present;
    // not reuse a live PTY for rare multi-step injections because only freshly
    // launched workspaces guarantee the PreInvocation hook and agent frontmatter.
    if (hot && !hasInputSteps && incomingLive && !incomingLive.detached && !incomingLive.closing &&
        incomingLive.pty.alive && incomingLive.pty.ready &&
        incomingLive.directory === resume.directory &&
        incomingLive.conversationId === resume.id &&
        incomingLive.inputs === resume.inputs) {
      const candidateKey = await hotSessionKey({
        root: incomingLive.directory,
        clipRoot: incomingLive.clipRoot,
        agyPath,
        model,
        effort,
        agent: agentName,
        env,
        mcp,
      })
      check()
      if (incomingLive.busy) throw tuiError("the live native TUI process is already busy", 409)
      if (candidateKey === incomingLive.sessionKey &&
          !incomingLive.detached && !incomingLive.closing &&
          incomingLive.pty.alive && incomingLive.pty.ready) {
        reused = true
      }
    }

    if (reused) {
      incomingLive.busy = true
      activeLive = incomingLive
      pty = incomingLive.pty
      workspace.root = incomingLive.directory
      workspace.scratch = incomingLive.scratch
      workspace.pidFile = path.join(incomingLive.scratch, "pty.pid")
      scratch = incomingLive.scratch
      clipRoot = incomingLive.clipRoot
      brain = workspaceBrain(incomingLive.directory)
      await assertTranscriptExists(brain, resume.id)
      if (parsedInput.images.length) {
        await fs.rm(clipRoot, { force: true, recursive: true })
        await fs.mkdir(clipRoot, { mode: 0o700 })
      }
      input = await prepareTuiInput(clipRoot, { prompt, parts, env: {} })
      check()
      pty.beginTurn({ onWake: abort })
    } else {
      if (incomingLive) {
        const fallbackErrors = incomingLive.pty.knownErrors() ?? resume.ptyErrors
        await incomingLive.close()
        effectiveResume = {
          directory: resume.directory,
          id: resume.id,
          inputs: resume.inputs,
          ...(fallbackErrors ? { ptyErrors: fallbackErrors } : {}),
        }
      }
      check()
      const local = await workspace.prepare(env, mcp, toolNames, agentName, hasInputSteps)
      brain = local.brain
      if (effectiveResume) await assertTranscriptExists(brain, effectiveResume.id)
      const launch = await workspace.prepareLaunch()
      scratch = launch.scratch
      if (hot) {
        clipRoot = path.join(scratch, "clip")
        await fs.mkdir(clipRoot, { mode: 0o700 })
        input = await prepareTuiInput(clipRoot, { prompt, parts, env: local.env })
        if (!input.imageCount) {
          for (const sub of ["clipboard-bin", "clipboard-data", "clipboard-runtime"]) {
            await fs.mkdir(path.join(clipRoot, sub), { recursive: true, mode: 0o700 })
          }
          local.env = hotClipboardEnv(clipRoot, local.env)
        } else {
          local.env = input.env
        }
        coldSessionKey = await hotSessionKey({
          root: workspace.root,
          clipRoot,
          agyPath,
          model,
          effort,
          agent: agentName,
          env,
          mcp,
        })
      } else {
        input = await prepareTuiInput(scratch, { prompt, parts, env: local.env })
        local.env = input.env
      }
      if (hasInputSteps) await stageInputSteps(local.cwd, steps, agentName)
      check()
      if (waitTools) {
        observer.resetToolsListed?.()
        observer.watchToolsListed?.(nudge)
      }
      const logFile = toolNames.length > 0 ? launch.logFile : undefined
      if (logFile) await fs.writeFile(logFile, "", { mode: 0o600 })
      pty = new TuiPty({
        agyPath: path.resolve(agyPath), model, effort, agent: agentName, local, pidFile: launch.pidFile, logFile, resume: effectiveResume, onWake: abort,
      })
      if (waitTools) observer.prepareTools?.()
      check()
      while (!pty.ready) await pause(35)
      check()
      pty.stopAnswering()
      // decision: gate cold-launch pasting on both MCP tools/list flush and
      // post-login experiment refresh (when the startup log records a pre-auth
      // ListExperiments failure or refresh start), plus a 200ms settle measured
      // from the latest readiness timestamp (failing 502 tools_not_loaded on
      // timeout), and truncate the startup log before paste and on hot idle;
      // not rely on tools/list alone, use /dev/fd/3 or a FIFO, or unlink the
      // log file while agy stays alive because agy 1.5.25 leaves customization
      // kind gates (including MCP) disabled until post-login refreshExperiments
      // runs Gate.Open, util-linux script does not inherit extra fds, and
      // unlinking an open log fd across hot reuse would retain prior turns'
      // logged prompts in an unlinked inode until exit whereas truncating
      // reclaims blocks immediately; revisit when agy exposes a deterministic
      // readiness signal or blocks turn dispatch on both MCP and experiment
      // refresh (docs/decisions/010-gate-cold-launch-on-experiment-refresh.md).
      if (toolNames.length > 0) {
        const toolsDeadline = performance.now() + Math.min(toolListTimeoutMs, timeoutMs)
        const settleLimit = Math.min(Math.max(READY_TIMEOUT, toolListSettleMs + 1000), timeoutMs)
        let settleDeadline = null
        let experimentsSatisfied = false
        const latestReadyAt = () => Math.max(
          waitTools ? (observer.toolsListedAt() ?? -Infinity) : -Infinity,
          pty.experimentsRefreshedAt ?? -Infinity,
        )
        // Reject a readiness signal recorded at or after toolsDeadline even if
        // it arrived during the first log read or woke sleep() before check(),
        // while accepting an on-time signal if the waiter resumed late.
        const checkReadyAt = () => {
          if (waitTools) {
            const listedAt = observer.toolsListedAt()
            if (listedAt !== null) {
              if (listedAt >= toolsDeadline) {
                toolsSatisfied = false
                phase = "tools"
                deadline = toolsDeadline
                throw expired()
              }
              toolsSatisfied = true
            }
          }
          if (!experimentsSatisfied && pty.experimentsRefreshedAt !== null) {
            if (pty.experimentsRefreshedAt >= toolsDeadline) {
              phase = "tools"
              deadline = toolsDeadline
              throw expired()
            }
            experimentsSatisfied = true
            observer.experimentsReady?.()
          }
        }
        const toolsPending = () => !toolsSatisfied || pty.needsExperimentsRefresh
        for (;;) {
          if (signal?.aborted || pty.turnFailure || pty.problem) check()
          await pty.readStartupLog()
          if (signal?.aborted || pty.turnFailure || pty.problem) check()
          checkReadyAt()
          if (toolsPending()) {
            phase = "tools"
            deadline = toolsDeadline
            settleDeadline = null
            check()
            await sleep(75)
            continue
          }
          phase = "ready"
          settleDeadline ??= performance.now() + settleLimit
          deadline = settleDeadline
          const settledFrom = latestReadyAt()
          if (!Number.isFinite(settledFrom)) break
          const remaining = toolListSettleMs - (performance.now() - settledFrom)
          if (remaining <= 0) break
          check()
          await sleep(remaining)
        }
        check()
        observer.watchToolsListed?.(null)
        await pty.truncateStartupLog()
      }
    }

    const text = input.expectedPrompt
    observer.phase?.("ready")
    phase = "submit"
    // All attachments share the paste deadline and the turn's cancellation path.
    limit(timeoutMs)
    // decision: paste via stdin, not --prompt-interactive because argv exposes
    // gateway prompts to other processes running as the same user.
    await input.paste(pty, { check, pause, nudge })
    pty.markPasted()
    limit(Math.min(SUBMIT_TIMEOUT, timeoutMs))
    const transcriptResume = reused
      ? { id: resume.id, inputs: resume.inputs, offset: incomingLive.transcriptOffset }
      : effectiveResume
    transcript = new Transcript(brain, text, allowedToolCalls, observer, transcriptResume, hasInputSteps ? steps : undefined)
    observer.submissionCheck?.(confirmSubmitted)
    for (;;) {
      // Read before checking the PTY error: an error can arrive with the
      // USER_INPUT row, and that row still establishes the retained turn.
      try { await transcript.read() } finally {
        markSubmitted()
      }
      if (transcript.submitted) break
      check()
      await sleep(75)
    }
    limit(timeoutMs)
    const plannerAdvanced = plannerProgress(brain, transcript.id, transcript.inputIndex, timeoutMs)
    observer.progress?.({ ...transcript.usage })
    check()
    for (;;) {
      const result = transcript.result()
      if (result) {
        if (!keep) return result
        if (hot && pty.alive && !signal?.aborted) {
          if (input.imageCount) await clearStagedClipboard(clipRoot)
          await pty.truncateStartupLog()
          if (pty.alive && !signal?.aborted) {
            if (activeLive) {
              activeLive.inputs = transcript.inputs
              activeLive.transcriptOffset = transcript.offset
              activeLive.busy = false
              pty.enterIdle(() => activeLive.handleIdleExit())
              kept = describe(activeLive.handle)
              keepLive = true
              return { ...result, conversation: kept }
            }
            const pid = await pty.readPid()
            if (pty.alive && !signal?.aborted) {
              const live = new LiveSession({
                pty,
                pid,
                directory: workspace.root,
                conversationId: transcript.id,
                inputs: transcript.inputs,
                scratch,
                clipRoot,
                sessionKey: coldSessionKey,
                transcriptOffset: transcript.offset,
              })
              activeLive = live
              pty.enterIdle(() => live.handleIdleExit())
              kept = describe(live.handle)
              keepLive = true
              return { ...result, conversation: kept }
            }
          }
        }
        kept = describe()
        return { ...result, conversation: kept }
      }
      await sleep(POLL_MS)
      // Check for progress before enforcing the deadline, including on the last poll.
      const updated = await transcript.read()
      const waiting = observer.waiting?.()
      const stream = observer.delta && transcript.submitted && !signal?.aborted && !transcript.result()
        ? (idx, snapshot) => transcript.sample(idx, snapshot) : undefined
      const advanced = !waiting && (stream || !updated) && await plannerAdvanced(deadline, stream)
      if (updated || waiting || advanced) limit(timeoutMs)
      if (updated) observer.progress?.({ ...transcript.usage })
      check()
    }
  } catch (err) {
    // decision: retain the original native transcript after a submitted turn,
    // except when AGY rejected a declared client tool as unknown (tools_not_loaded);
    // not replay the client history when recorded native work still exists, and
    // not retain a toolless turn because resuming it replays a poisoned INVALID row.
    if (keep && transcript?.submitted && err?.code !== "tools_not_loaded") kept = describe()
    const failure = err instanceof Error && Number.isInteger(err.statusCode) ? err : tuiError("could not run or read the native TUI")
    throw Object.assign(failure, {
      phase: failure.phase ?? phase,
      conversation: kept,
      ...(transcript?.partialSubmission ? { partialSubmission: true, noRetry: true } : {}),
      nativeError: err?.nativeError ?? String(err?.message ?? err).slice(0, 8192),
    })
  } finally {
    observer.watchToolsListed?.(null)
    observer.submissionCheck?.(null)
    nudge()
    signal?.removeEventListener("abort", abort)
    const aborted = Boolean(signal?.aborted)
    if (aborted && keepLive) {
      keepLive = false
      if (kept) delete kept.live
    }
    if (!keepLive) {
      try {
        if (activeLive) {
          activeLive.detached = true
          activeLive.busy = false
        }
        if (pty) await pty.stop()
        if (activeLive) activeLive.markClosed()
        if (aborted) {
          throw Object.assign(cancelled(), {
            conversation: kept,
            phase,
            ...(transcript?.partialSubmission ? { partialSubmission: true, noRetry: true } : {}),
          })
        }
      } catch (err) {
        if (!err.conversation) kept = undefined
        throw err
      } finally {
        await workspace.cleanup(kept)
      }
    }
  }
}
