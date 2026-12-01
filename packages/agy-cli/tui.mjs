import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { prepareTuiInput } from "./tui-input.mjs"
import { TuiPty } from "./tui-pty.mjs"
import { assertTranscriptExists, Transcript } from "./tui-transcript.mjs"
import { bridgeModelName, bridgeToolNames, CUSTOM_AGENT, TuiWorkspace } from "./tui-workspace.mjs"

// AGY 1.5.18 measured under a second to readiness and to the submitted row.
// These bounds only end a terminal that never gets there.
const READY_TIMEOUT = 30_000
const SUBMIT_TIMEOUT = 30_000
const INITIAL_PTY_DETAIL = { chars: 0, pasteMode: false, deviceQueries: 0 }

function tuiError(message, statusCode = 502) {
  return Object.assign(new Error(`agy bridge: ${message}`), { statusCode })
}

function cancelled() {
  return Object.assign(tuiError("the TUI turn was cancelled", 499), { name: "AbortError" })
}

// timeoutMs bounds the time a submitted turn may go without a new transcript
// row; startup has its own shorter bounds. observer.waiting() is true while the
// bridge holds one of this turn's tool calls for the client, which is not a
// lack of progress. observer.progress receives the turn's token totals and call
// count after new rows, observer.phase the "ready" and "submitted" milestones,
// and observer.submissionCheck an on-demand transcript check after paste.
// keep leaves the private directory of a recorded turn in place on success
// or failure; the caller owns the returned conversation. resume takes it back
// and continues its native conversation with this turn.
export async function runTui(agyPath, {
  prompt, parts, model, effort, agent = CUSTOM_AGENT, signal, timeoutMs = 120_000, env = {}, mcp, observer = {}, keep = false, resume,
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
  const toolNames = bridgeToolNames(mcp)
  const allowedToolCalls = new Set(toolNames.map(bridgeModelName))
  const workspace = new TuiWorkspace(resume)
  let pty, kept, transcript
  const describe = () => {
    const ptyErrors = pty?.knownErrors()
    return {
      directory: workspace.root,
      id: transcript.id,
      inputs: transcript.inputs,
      ...(ptyErrors ? { ptyErrors } : {}),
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
  const expired = () => Object.assign(tuiError({
    ready: "the native TUI did not become ready",
    submit: "the native TUI did not accept the prompt",
    turn: "the native TUI turn made no progress",
  }[phase], 504), phase === "ready" ? { detail: pty?.detail() ?? { ...INITIAL_PTY_DETAIL } } : {})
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
    const local = await workspace.prepare(env, mcp, toolNames, agentName)
    if (resume) await assertTranscriptExists(local.brain, resume.id)
    const { scratch, pidFile } = await workspace.prepareLaunch()
    const input = await prepareTuiInput(scratch, { prompt, parts, env: local.env })
    const text = input.expectedPrompt
    local.env = input.env
    check()
    pty = new TuiPty({
      agyPath: path.resolve(agyPath), model, effort, agent: agentName, local, pidFile, resume, onWake: abort,
    })
    while (!pty.ready) await pause(35)
    check()
    observer.phase?.("ready")
    phase = "submit"
    // Each image attachment has its own bound inside the paste.
    limit(timeoutMs)
    pty.stopAnswering()
    // decision: paste via stdin, not --prompt-interactive because argv exposes
    // gateway prompts to other processes running as the same user.
    await input.paste(pty.stdin, pause, () => pty.screenText())
    pty.markPasted()
    limit(Math.min(SUBMIT_TIMEOUT, timeoutMs))
    transcript = new Transcript(local.brain, text, allowedToolCalls, observer, resume)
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
    observer.progress?.({ ...transcript.usage })
    check()
    for (;;) {
      const result = transcript.result()
      if (result) {
        if (!keep) return result
        kept = describe()
        return { ...result, conversation: kept }
      }
      await sleep(75)
      if (observer.waiting?.()) limit(timeoutMs)
      // Read before checking the bound, so a row written just before it counts.
      if (await transcript.read()) {
        limit(timeoutMs)
        observer.progress?.({ ...transcript.usage })
      }
      check()
    }
  } catch (err) {
    // decision: retain the original native transcript after a submitted turn;
    // not replay the client history because the recorded native work still exists.
    if (keep && transcript?.submitted) kept = describe()
    const failure = err instanceof Error && Number.isInteger(err.statusCode) ? err : tuiError("could not run or read the native TUI")
    throw Object.assign(failure, { phase: failure.phase ?? phase, conversation: kept,
      nativeError: err?.nativeError ?? String(err?.message ?? err).slice(0, 8192) })
  } finally {
    observer.submissionCheck?.(null)
    nudge()
    signal?.removeEventListener("abort", abort)
    try {
      if (pty) await pty.stop()
      if (signal?.aborted) throw Object.assign(cancelled(), { conversation: kept, phase })
    } catch (err) {
      if (!err.conversation) kept = undefined
      throw err
    } finally {
      await workspace.cleanup(kept)
    }
  }
}
