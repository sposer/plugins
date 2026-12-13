import { spawn } from "node:child_process"
import fsSync from "node:fs"
import fs from "node:fs/promises"
import { StringDecoder } from "node:string_decoder"
import { setTimeout as delay } from "node:timers/promises"

const SCRIPT = "/usr/bin/script"
const PASTE_ON = "\x1b[?2004h"
const READY = "? for shortcuts"
// Primary device attributes, which AGY asks for at startup.
const DEVICE_QUERY = /\x1b\[0?c/g
const DEVICE_ANSWER = "\x1b[?62;c"
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const MAX_STARTUP_LOG = 4 * 1024 * 1024
const STARTUP_LOG_CHUNK = 16 * 1024
const STARTUP_LOG_MAX_CARRY = 64 * 1024
// AGY 1.5.25 log lines from MendelStateCache.pollLocked and store.Manager.refreshExperiments.
// Cold launches poll ListExperiments before OAuth loads, leaving customization
// kind gates (including MCP) disabled until post-login experiment refresh runs.
const FAILED_EXPERIMENTS_POLL = "Failed to poll ListExperiments"
const STARTING_EXPERIMENTS_REFRESH = "Starting experiment refresh after login"
const EXPERIMENTS_REFRESHED = "Experiments refreshed after login"
const EXPERIMENTS_REFRESH_FAILED = "Failed to refresh experiments"

function tuiError(message, statusCode = 502) {
  return Object.assign(new Error(`agy bridge: ${message}`), { statusCode })
}

export const stripAnsi = text => text.replace(ANSI, "")

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function reportedFailures(screen) {
  // Match the UI's own error banners, not arbitrary words in model output.
  const banners = [...screen.matchAll(/\x1b\[31m⚠ (?:agent executor error|Error:)[^\r\n]*(?=[\r\n])/gi)]
  return banners.map((match, i) => {
    const [banner] = match
    const details = screen.slice(match.index + banner.length, banners[i + 1]?.index)
    const id = /^\x1b\[90mError ID: ([\da-f-]+)(?=[\x1b\r\n])/mi.exec(details)?.[1]
    const status = Number(/\bError (4\d\d|5\d\d)\b/i.exec(banner)?.[1])
    const message = stripAnsi(banner)
    const wrapped = /^(?:\r?\n\x1b\[31m[^\r\n]+)*/.exec(details)[0]
    const error = Object.assign(tuiError("the native TUI turn failed", status || 502), {
      nativeError: `${message}${stripAnsi(wrapped)}${id ? `\nError ID: ${id}` : ""}`.slice(0, 8192),
    })
    return { id, message, error }
  })
}

export function launchCommand(agyPath, model, effort, pidFile, conversation, agent, logFile = "/dev/null") {
  // decision: use native default mode with explicit denies; not plan because
  // agy rewrites the prompt as /plan and injects planning/artifact instructions.
  const args = [agyPath, "--model", model, "--log-file", logFile || "/dev/null"]
  if (conversation) args.push("--conversation", conversation)
  if (agent) args.push("--agent", agent)
  if (effort) args.push("--effort", effort)
  // util-linux script creates a second session whose leader is its command
  // shell. exec preserves that PID and lets cleanup signal the entire PTY group.
  return `printf '%s' "$$" > ${quote(pidFile)} && exec ${args.map(quote).join(" ")}`
}

function launch(agyPath, model, effort, local, pidFile, conversation, agent, logFile) {
  const command = launchCommand(agyPath, model, effort, pidFile, conversation, agent, logFile)
  return spawn(SCRIPT, ["-q", "-e", "-E", "never", "-c", command, "/dev/null"], {
    ...local, stdio: ["pipe", "pipe", "ignore"],
  })
}

async function waitClosed(closed, ms) {
  const timer = new AbortController()
  try { return await Promise.race([closed.then(() => true), delay(ms, false, { signal: timer.signal })]) }
  finally { timer.abort() }
}

async function stopProcessGroup(child, closed, pidFile, knownPid) {
  async function signalGroup(signal) {
    let pid = null
    try {
      const parsed = Number(await fs.readFile(pidFile, "utf8"))
      if (Number.isSafeInteger(parsed) && parsed > 1) pid = parsed
    } catch (err) {
      if (err.code !== "ENOENT") throw err
    }
    if (pid === null && Number.isSafeInteger(knownPid) && knownPid > 1) pid = knownPid
    if (pid === null) return false
    try {
      process.kill(-pid, signal)
      return true
    } catch (err) {
      if (err.code !== "ESRCH") throw err
    }
    return false
  }
  if (!await signalGroup("SIGTERM")) child.kill("SIGTERM")
  await waitClosed(closed, 500)
  await signalGroup("SIGKILL")
  if (!await waitClosed(closed, 500)) {
    child.kill("SIGKILL")
    await closed
  }
  child.stdin?.destroy()
}

export class TuiPty {
  #child
  #closed
  #exited = false
  #stopping = null
  #pidFile
  #pid = null
  #logFile
  #logOffset = 0
  #logDecoder = new StringDecoder("utf8")
  #logCarry = ""
  #logBuf = null
  #logDone = false
  #experiments = { failedPoll: false, startingRefresh: false, refreshedAt: null, refreshFailed: false }
  #replayingHistory
  #oldErrors
  #answering = true
  #queryTail = ""
  #screen = ""
  #onScreen
  #pasted = false
  #active = true
  #onWake
  #onIdleExit
  ready = false
  problem
  turnFailure
  stats = { chars: 0, pasteMode: false, deviceQueries: 0 }

  constructor({ agyPath, model, effort, agent, local, pidFile, logFile, resume, onWake }) {
    this.#pidFile = pidFile
    this.#logFile = logFile || null
    this.#replayingHistory = Boolean(resume)
    // A redraw can arrive after paste, even if its banner was not in the startup screen window.
    this.#oldErrors = new Map(resume?.ptyErrors)
    this.#onWake = onWake
    const child = launch(agyPath, model, effort, local, pidFile, resume?.id, agent, logFile)
    this.#child = child
    let markClosed
    this.#closed = new Promise(resolve => { markClosed = resolve })
    const finish = () => {
      if (this.#exited) return
      this.#exited = true
      markClosed()
      if (!this.#active) this.#onIdleExit?.()
    }
    child.once("error", () => {
      this.problem ||= tuiError("could not launch the native TUI or util-linux script", 503)
      finish()
      this.#onWake?.()
    })
    child.once("close", () => {
      this.problem ||= tuiError("the native TUI exited before a complete turn")
      finish()
      this.#onWake?.()
    })
    child.stdin.on("error", () => {
      this.problem ||= tuiError("could not send input to the native TUI")
      this.#onWake?.()
    })
    child.stdout.setEncoding("utf8").on("data", chunk => this.#onData(chunk))
  }

  get stdin() {
    return this.#child.stdin
  }

  get pid() {
    return this.#pid ?? this.#child.pid ?? null
  }

  get closed() {
    return this.#closed
  }

  get alive() {
    return Boolean(
      !this.#exited && !this.#stopping && !this.problem && !this.turnFailure &&
      this.#child.stdin?.writable && !this.#child.stdin?.destroyed,
    )
  }

  async readPid() {
    if (this.#pid !== null) return this.#pid
    try {
      const pid = Number(await fs.readFile(this.#pidFile, "utf8"))
      if (Number.isSafeInteger(pid) && pid > 1) {
        this.#pid = pid
        return pid
      }
    } catch (err) {
      if (err.code !== "ENOENT") throw err
    }
    return this.#child.pid ?? null
  }

  get needsExperimentsRefresh() {
    return Boolean(
      (this.#experiments.failedPoll || this.#experiments.startingRefresh) &&
      this.#experiments.refreshedAt === null,
    )
  }

  get experimentsRefreshedAt() {
    return this.#experiments.refreshedAt
  }

  get experimentsState() {
    if (this.#experiments.refreshedAt !== null) return "refreshed"
    if (this.#experiments.refreshFailed) return "failed"
    if (this.#experiments.startingRefresh) return "refreshing"
    if (this.#experiments.failedPoll) return "waiting"
    return null
  }

  watchScreen(listener) {
    // Only output since registration can acknowledge this paste. Reuse the
    // rolling window so ANSI sequences and messages can span PTY chunks.
    const start = this.stats.chars
    this.#onScreen = painted => {
      const output = painted.slice(start - this.stats.chars)
      listener(stripAnsi(output), output)
    }
    return () => { this.#onScreen = undefined }
  }

  detail() {
    const experiments = this.experimentsState
    return experiments ? { ...this.stats, experiments } : { ...this.stats }
  }

  async readStartupLog() {
    if (!this.#logFile || this.#logDone || this.#experiments.refreshedAt !== null) return false
    if (this.#logOffset >= MAX_STARTUP_LOG) return false
    let handle
    let progressed = false
    try {
      handle = await fs.open(this.#logFile, "r")
      this.#logBuf ??= Buffer.allocUnsafe(STARTUP_LOG_CHUNK)
      while (this.#logOffset < MAX_STARTUP_LOG && this.#experiments.refreshedAt === null) {
        const remaining = Math.min(STARTUP_LOG_CHUNK, MAX_STARTUP_LOG - this.#logOffset)
        const { bytesRead } = await handle.read(this.#logBuf, 0, remaining, this.#logOffset)
        if (!bytesRead) break
        this.#logOffset += bytesRead
        progressed = true
        this.#feedStartupLog(this.#logDecoder.write(this.#logBuf.subarray(0, bytesRead)))
      }
      return progressed
    } catch (err) {
      if (err.code === "ENOENT") return false
      throw err
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  async truncateStartupLog() {
    if (!this.#logFile) return
    this.#logDone = true
    this.#logCarry = ""
    this.#logBuf = null
    await fs.truncate(this.#logFile, 0).catch(() => {})
  }

  #feedStartupLog(text) {
    const lines = (this.#logCarry + text).split("\n")
    this.#logCarry = lines.pop()
    for (const line of lines) this.#inspectStartupLogLine(line)
    if (this.#logCarry.length > STARTUP_LOG_MAX_CARRY) {
      this.#inspectStartupLogLine(this.#logCarry)
      this.#logCarry = this.#logCarry.slice(-STARTUP_LOG_MAX_CARRY)
    }
  }

  #inspectStartupLogLine(line) {
    if (!line) return
    if (line.includes(FAILED_EXPERIMENTS_POLL)) this.#experiments.failedPoll = true
    if (line.includes(STARTING_EXPERIMENTS_REFRESH)) this.#experiments.startingRefresh = true
    if (line.includes(EXPERIMENTS_REFRESH_FAILED)) this.#experiments.refreshFailed = true
    if (this.#experiments.refreshedAt === null && line.includes(EXPERIMENTS_REFRESHED)) {
      this.#experiments.refreshedAt = performance.now()
    }
  }

  knownErrors() {
    return this.#oldErrors.size ? [...this.#oldErrors].slice(-16) : undefined
  }

  stopAnswering() {
    this.#answering = false
  }

  markPasted() {
    this.#pasted = true
    this.#replayingHistory = false
    this.#screen = ""
  }

  enterIdle(onIdleExit) {
    this.#active = false
    this.#pasted = false
    this.#replayingHistory = false
    this.#answering = false
    this.#onWake = undefined
    this.#onIdleExit = onIdleExit
    if (this.#exited) onIdleExit?.()
  }

  beginTurn({ onWake }) {
    this.#active = true
    this.#pasted = false
    this.#replayingHistory = false
    this.#answering = false
    this.#screen = ""
    this.#onWake = onWake
  }

  #onData(chunk) {
    this.stats.chars += chunk.length
    // decision: answer the startup device-attributes query as a terminal does;
    // not leave it unanswered because AGY 1.5.18 reached readiness sooner with
    // the answer. Answers stop before the paste so they never land in the prompt.
    // Its other startup queries stay unanswered, so AGY keeps the legacy key
    // encoding that the paste and Enter use.
    if (this.#answering) {
      const scan = this.#queryTail + chunk
      let end = 0
      for (const match of scan.matchAll(DEVICE_QUERY)) {
        this.stats.deviceQueries++
        this.#child.stdin.write(DEVICE_ANSWER)
        end = match.index + match[0].length
      }
      // A query split across chunks is at most three characters long so far.
      this.#queryTail = scan.slice(Math.max(end, scan.length - 3))
    }
    const painted = this.#screen + chunk
    this.#screen = painted.slice(-8192)
    this.#onScreen?.(painted)
    this.stats.pasteMode ||= this.#screen.includes(PASTE_ON)
    if (!this.ready && this.stats.pasteMode && stripAnsi(this.#screen).includes(READY)) this.ready = true
    for (const { id, message, error } of reportedFailures(painted)) {
      // decision: compare AGY's error IDs on resume; not its error text
      // because a repaint and a fresh failure may have identical text.
      const known = id ? this.#oldErrors.has(id) : [...this.#oldErrors.values()].includes(message)
      if (this.#replayingHistory && !this.#pasted) this.#oldErrors.set(id ?? message, message)
      else if (!known) {
        this.#oldErrors.set(id ?? message, message)
        this.turnFailure ??= error
        this.#onWake?.()
      }
    }
  }

  stop() {
    if (this.#stopping) return this.#stopping
    const wake = this.#onWake
    this.#onWake = undefined
    this.#onIdleExit = undefined
    this.#logCarry = ""
    this.#logBuf = null
    this.#stopping = this.#exited
      ? (this.#child.stdin?.destroy(), this.#closed)
      : stopProcessGroup(this.#child, this.#closed, this.#pidFile, this.#pid)
    wake?.()
    return this.#stopping
  }

  stopSync() {
    const wake = this.#onWake
    this.#onWake = undefined
    this.#onIdleExit = undefined
    this.#logCarry = ""
    this.#logBuf = null
    if (this.#exited) {
      this.#child.stdin?.destroy()
      return
    }
    this.#stopping ??= this.#closed
    let pid = this.#pid
    if (pid === null) {
      try {
        const parsed = Number(fsSync.readFileSync(this.#pidFile, "utf8"))
        if (Number.isSafeInteger(parsed) && parsed > 1) pid = parsed
      } catch {}
    }
    if (Number.isSafeInteger(pid) && pid > 1) {
      try { process.kill(-pid, "SIGKILL") } catch {}
    }
    try { this.#child.kill("SIGKILL") } catch {}
    this.#child.stdin?.destroy()
    wake?.()
  }
}
