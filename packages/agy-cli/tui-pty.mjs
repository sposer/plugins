import { spawn } from "node:child_process"
import fsSync from "node:fs"
import fs from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"

const SCRIPT = "/usr/bin/script"
const PASTE_ON = "\x1b[?2004h"
const READY = "? for shortcuts"
// Primary device attributes, which AGY asks for at startup.
const DEVICE_QUERY = /\x1b\[0?c/g
const DEVICE_ANSWER = "\x1b[?62;c"
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g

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

export function launchCommand(agyPath, model, effort, pidFile, conversation, agent) {
  // decision: use native default mode with explicit denies; not plan because
  // agy rewrites the prompt as /plan and injects planning/artifact instructions.
  const args = [agyPath, "--model", model, "--log-file", "/dev/null"]
  if (conversation) args.push("--conversation", conversation)
  if (agent) args.push("--agent", agent)
  if (effort) args.push("--effort", effort)
  // util-linux script creates a second session whose leader is its command
  // shell. exec preserves that PID and lets cleanup signal the entire PTY group.
  return `printf '%s' "$$" > ${quote(pidFile)} && exec ${args.map(quote).join(" ")}`
}

function launch(agyPath, model, effort, local, pidFile, conversation, agent) {
  const command = launchCommand(agyPath, model, effort, pidFile, conversation, agent)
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
  #replayingHistory
  #oldErrors
  #answering = true
  #queryTail = ""
  #screen = ""
  #pasted = false
  #active = true
  #onWake
  #onIdleExit
  ready = false
  problem
  turnFailure
  stats = { chars: 0, pasteMode: false, deviceQueries: 0 }

  constructor({ agyPath, model, effort, agent, local, pidFile, resume, onWake }) {
    this.#pidFile = pidFile
    this.#replayingHistory = Boolean(resume)
    // A redraw can arrive after paste, even if its banner was not in the startup screen window.
    this.#oldErrors = new Map(resume?.ptyErrors)
    this.#onWake = onWake
    const child = launch(agyPath, model, effort, local, pidFile, resume?.id, agent)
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

  screenText() {
    return stripAnsi(this.#screen)
  }

  detail() {
    return { ...this.stats }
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
