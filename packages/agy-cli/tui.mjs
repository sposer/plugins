import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { terminalCredential, tokenFile } from "./account.mjs"
import { writeDefaultAgentFiles } from "./default-agent.mjs"
import { processExists } from "./proc.mjs"
import { prepareTuiInput } from "./tui-input.mjs"

const SCRIPT = "/usr/bin/script"
const ROOT_PREFIX = "magpie-agy-tui-"
// Names the bridge process that owns a private directory. A restarted
// container can give its new process the old PID; the start time differs.
const OWNER_FILE = "owner.json"
const OWNER = { pid: process.pid, origin: Math.round(performance.timeOrigin) }
const SWEEP_EVERY = 60 * 60 * 1000
let sweptAt = -Infinity
const MAX_TRANSCRIPT = 32 * 1024 * 1024
const PASTE_ON = "\x1b[?2004h"
const READY = "? for shortcuts"
// AGY 1.5.18 measured under a second to readiness and to the submitted row.
// These bounds only end a terminal that never gets there.
const READY_TIMEOUT = 30_000
const SUBMIT_TIMEOUT = 30_000
// Primary device attributes, which AGY asks for at startup.
const DEVICE_QUERY = /\x1b\[0?c/g
const DEVICE_ANSWER = "\x1b[?62;c"
const BRIDGE_SERVER = "bridge"
const BRIDGE_INSTRUCTIONS = "Use only the client MCP tools for tool calls."
const TEXT_INSTRUCTIONS = "Answer in text. Every tool is turned off in this session."
// How AGY 1.5.20 records a call that the session's hook (tool-gate.mjs) denied.
const HOOK_DENIED = "tool call denied by pre-tool hook: "
const MCP_SERVER_PATH = fileURLToPath(new URL("./mcp-server.mjs", import.meta.url))
const bridgeModelName = name => `mcp_${BRIDGE_SERVER}_${name}`
// Local action namespaces in https://antigravity.google/docs/permissions?tab=cli.
const DENY_LOCAL = ["read_file", "write_file", "read_url", "execute_url", "download_url", "command", "unsandboxed"]
  .map(action => `${action}(*)`)

function bridgeToolNames(mcp) {
  if (mcp === undefined) return []
  if (!Array.isArray(mcp?.tools) || !Number.isInteger(mcp.port) || mcp.port < 1 || mcp.port > 65535 ||
      typeof mcp.token !== "string" || !mcp.token) {
    throw tuiError("invalid TUI MCP configuration")
  }
  const names = mcp.tools.map(tool => tool?.name)
  // These names go inside individual permission selectors, never as patterns.
  if (names.some(name => typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name))) {
    throw tuiError("invalid TUI MCP tool name", 400)
  }
  return names
}

function tuiError(message, statusCode = 502) {
  return Object.assign(new Error(`agy bridge: ${message}`), { statusCode })
}

function cancelled() {
  return Object.assign(tuiError("the TUI turn was cancelled", 499), { name: "AbortError" })
}

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

// Removes private directories whose bridge process is gone, including the
// conversations it kept for resumption. A directory without an owner file
// (still being created, or from an older bridge) stays.
async function sweep() {
  const now = performance.now()
  if (now - sweptAt < SWEEP_EVERY) return
  sweptAt = now
  const tmp = os.tmpdir()
  for (const name of await fs.readdir(tmp).catch(() => [])) {
    if (!name.startsWith(ROOT_PREFIX)) continue
    const dir = path.join(tmp, name)
    let owner
    try { owner = JSON.parse(await fs.readFile(path.join(dir, OWNER_FILE), "utf8")) } catch { continue }
    const gone = owner?.pid === OWNER.pid ? owner.origin !== OWNER.origin : !processExists(owner?.pid)
    if (gone) await fs.rm(dir, { force: true, recursive: true }).catch(() => {})
  }
}

const transcriptFile = (brain, id) => path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl")

// Writes the private configuration of one launch. A kept conversation's
// directory gets it again: its MCP port and token belong to the new turn.
async function setup(root, env, mcp, toolNames) {
  const home = path.join(root, "home")
  const cwd = path.join(root, "work")
  const cli = path.dirname(tokenFile(home))
  const cache = path.join(cli, "cache")
  await fs.mkdir(cwd, { recursive: true, mode: 0o700 })
  await fs.mkdir(cache, { recursive: true, mode: 0o700 })

  // Do not load settings, MCP, plugins or other state from the selected HOME.
  const credential = terminalCredential(env)
  let token
  if (credential && !credential.adc) {
    try { token = await fs.readFile(credential.file) } catch (err) {
      if (err.code !== "ENOENT") throw err
    }
  }
  // A kept conversation signs in only as its account does now.
  if (token) await fs.writeFile(tokenFile(home), token, { mode: 0o600 })
  else await fs.rm(tokenFile(home), { force: true })
  const write = (file, object) => fs.writeFile(file, JSON.stringify(object), { mode: 0o600 })
  // --settings in 1.5.18 does not accept strictMode. Trust only the empty
  // workspace created above; trusting it does not override the explicit denies.
  const bridge = toolNames.length > 0
  const geminiDir = path.dirname(cli)
  const config = path.join(geminiDir, "config")
  await write(path.join(cli, "settings.json"), {
    strictMode: true,
    trustedWorkspaces: [cwd],
    permissions: {
      allow: toolNames.map(name => `mcp(${BRIDGE_SERVER}/${name})`),
      ask: [],
      deny: bridge ? DENY_LOCAL : [...DENY_LOCAL, "mcp(*)"],
    },
  })
  // The default agent also offers AGY's own tools; the hook denies every call
  // but the client's, including those no permission covers, such as subagents
  // and questions to the terminal user.
  await writeDefaultAgentFiles(cwd, {
    instructions: bridge ? BRIDGE_INSTRUCTIONS : TEXT_INSTRUCTIONS,
    allowed: toolNames.map(bridgeModelName),
    geminiDir,
  })
  if (bridge) {
    // Use the same stdio configuration written by `agy mcp add` in the private HOME.
    await fs.mkdir(config, { recursive: true, mode: 0o700 })
    await write(path.join(config, "mcp_config.json"), { mcpServers: {
      [BRIDGE_SERVER]: {
        command: process.execPath,
        args: [MCP_SERVER_PATH],
        env: { AGY_BRIDGE_CONTROL_PORT: String(mcp.port), AGY_BRIDGE_TOKEN: mcp.token },
      },
    } })
  } else {
    await fs.rm(path.join(config, "mcp_config.json"), { force: true })
  }
  // Local UI state for an already configured gateway account. Do not send
  // wizard keystrokes (which can also toggle the default data-use checkbox).
  await write(path.join(cache, "onboarding.json"), {
    consumerOnboardingComplete: true, enterpriseOnboardingComplete: true, onboardingComplete: true,
  })

  const local = {
    ...env,
    HOME: home,
    ...(credential?.adc ? { GOOGLE_APPLICATION_CREDENTIALS: credential.file } : {}),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    NO_COLOR: undefined,
    AGY_CLI_DISABLE_AUTO_UPDATE: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "true",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    SSH_CONNECTION: env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
  }
  for (const name of ["ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_CONFIG_REL_DIR",
    "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_EXECUTABLE_DATA_DIR", "ANTIGRAVITY_PROJECT_ID",
    "AGY_CLI_INTERACTIVE_HEADLESS", "AGY_CLI_NONINTERACTIVE_HEADLESS", "AGY_CLI_OSC7501_MESSAGES"]) delete local[name]
  return { cwd, env: local, brain: path.join(cli, "brain") }
}

function reportedFailures(screen) {
  // Match the UI's own error banners, not arbitrary words in model output.
  const banners = [...screen.matchAll(/\x1b\[31m⚠ (?:agent executor error|Error:)[^\r\n]*(?=[\r\n])/gi)]
  return banners.map((match, i) => {
    const [banner] = match
    const details = screen.slice(match.index + banner.length, banners[i + 1]?.index)
    const id = /^\x1b\[90mError ID: ([\da-f-]+)(?=[\x1b\r\n])/mi.exec(details)?.[1]
    const status = Number(/\bError (4\d\d|5\d\d)\b/i.exec(banner)?.[1])
    const withoutAnsi = text => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    const message = withoutAnsi(banner)
    const wrapped = /^(?:\r?\n\x1b\[31m[^\r\n]+)*/.exec(details)[0]
    const error = Object.assign(tuiError("the native TUI turn failed", status || 502), {
      nativeError: `${message}${withoutAnsi(wrapped)}${id ? `\nError ID: ${id}` : ""}`.slice(0, 8192),
    })
    return { id, message, error }
  })
}

const tokens = (row, key) => Number.isSafeInteger(row[key]) && row[key] >= 0 ? row[key] : 0

// AGY 1.5.18 and 1.5.19 can expand pasted tabs to four spaces on short inputs.
const expandTabs = text => text.replaceAll("\t", "    ")

const codePoint = (text, at) => {
  const code = text.codePointAt(at)
  return code === undefined ? "end" : `U+${code.toString(16).toUpperCase().padStart(4, "0")}`
}

// decision: let the recorded request omit non-ASCII characters; not list the
// characters AGY drops because 1.5.19 drops format, private-use, unassigned and
// replacement characters by its own Unicode tables, which can differ from this
// runtime's. ASCII text still matches in order, so a request AGY cut and marked
// "<truncated N bytes>" does not pass.
// Returns where the recorded request departs from the submitted one, without either text.
function departure(expected, actual) {
  let j = 0
  for (let i = 0; i < expected.length; i++) {
    const code = expected.charCodeAt(i)
    if (code === actual.charCodeAt(j)) j++
    else if (code < 0x80) {
      return { expected_chars: expected.length, recorded_chars: actual.length, at: i,
        expected: codePoint(expected, i), recorded: codePoint(actual, j) }
    }
  }
  return null
}

// decision: read completed native transcript rows; not PTY repaint bytes
// because edits and wrapping are not append-only model text. Revisit when AGY
// exposes reply deltas before step completion (docs/decisions/001-native-agy-tool-routing.md).
// Reads the rows AGY appends for the submitted turn, from the last read offset.
// In a resumed conversation, the requests of its earlier turns are passed over.
class Transcript {
  #brain
  #file
  #offset = 0
  #decoder = new StringDecoder("utf8")
  // A partially written last row is not part of the turn yet.
  #carry = ""
  #request
  #allowedToolCalls
  #observer
  #clientToolSteps
  #thinkingThrough = 0
  // Calls of AGY's own tools that AGY has not yet recorded as refused.
  #refusing = 0
  #reply
  #earlier
  #passed

  constructor(brain, prompt, allowedToolCalls, observer, resume) {
    this.#brain = brain
    this.#observer = observer
    this.#request = expandTabs(`<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`)
    this.#allowedToolCalls = allowedToolCalls
    if (resume) {
      this.id = resume.id
      this.#file = transcriptFile(brain, resume.id)
    }
    this.#earlier = resume?.inputs ?? 0
    this.#reset()
  }

  #reset() {
    this.#offset = 0
    this.#decoder = new StringDecoder("utf8")
    this.#carry = ""
    this.#reply = undefined
    this.#refusing = 0
    this.#clientToolSteps = new Map()
    this.#passed = 0
    this.submitted = false
    this.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 0, toolCalls: 0 }
  }

  // Requests in the conversation once this turn's is recorded.
  get inputs() {
    return this.#passed + (this.submitted ? 1 : 0)
  }

  // Returns whether new rows were read.
  async read() {
    try {
      if (!this.#file) {
        const dirs = (await fs.readdir(this.#brain, { withFileTypes: true })).filter(entry => entry.isDirectory() &&
          /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(entry.name))
        if (!dirs.length) return false
        if (dirs.length !== 1) throw tuiError("more than one native TUI conversation was created")
        this.id = dirs[0].name
        this.#file = transcriptFile(this.#brain, this.id)
      }
      const stat = await fs.stat(this.#file)
      if (!stat.isFile() || stat.size > MAX_TRANSCRIPT) throw tuiError("the native TUI transcript is too large or invalid")
      // AGY appends rows. A shorter file was rewritten, so read it again from the start.
      if (stat.size < this.#offset) this.#reset()
      if (stat.size === this.#offset) return false
      const handle = await fs.open(this.#file, "r")
      let read
      try {
        const buffer = Buffer.alloc(stat.size - this.#offset)
        read = (await handle.read(buffer, 0, buffer.length, this.#offset)).bytesRead
        this.#offset += read
        this.#feed(this.#decoder.write(buffer.subarray(0, read)))
      } finally {
        await handle.close()
      }
      return read > 0
    } catch (err) {
      if (err.code !== "ENOENT") throw err
      return false
    }
  }

  #feed(text) {
    const lines = (this.#carry + text).split("\n")
    this.#carry = lines.pop()
    for (const line of lines) if (line) this.#row(JSON.parse(line))
  }

  #row(row) {
    if (row.type === "USER_INPUT") {
      if (this.#passed < this.#earlier) {
        this.#passed++
        return
      }
      if (this.submitted || row.source !== "USER_EXPLICIT" || row.status !== "DONE") {
        throw tuiError("the native TUI transcript did not match the submitted turn")
      }
      const detail = departure(this.#request, expandTabs(typeof row.content === "string" ? row.content : ""))
      if (detail) throw Object.assign(tuiError("the native TUI transcript did not match the submitted turn"), { transcript: detail })
      this.submitted = true
      return
    }
    if (!this.submitted) return
    // AGY fails a call of its own tools before it runs, by the session's hook
    // or its own argument check, and the model goes on in the same turn.
    if (this.#refusing && row.type === "GENERIC" && typeof row.error === "string" &&
        (row.status === "ERROR" && row.error.startsWith(HOOK_DENIED) ||
         row.status === "INVALID" && row.error.startsWith("invalid arguments"))) {
      this.#refusing--
      return
    }
    const ordinal = this.#clientToolSteps.get(row.step_index)
    if (ordinal !== undefined && row.type === "GENERIC" && row.source === "MODEL") {
      const returned = this.#observer.toolReturned?.(ordinal)
      // AGY records a client result with isError as a failed tool step, not
      // a failed turn. Its model can still proceed with that function response.
      if (returned && (row.status === "DONE" || (row.status === "ERROR" && returned.isError))) {
        this.#observer.toolRecorded?.(ordinal)
        this.#clientToolSteps.delete(row.step_index)
        return
      }
    }
    if (row.error || /^(?:ERROR|FAILED|INVALID|CANCEL(?:L?ED)|ABORTED)$/.test(row.status) || row.type === "ERROR") {
      throw Object.assign(tuiError("the native TUI turn failed"), { nativeError: {
        source: "transcript", type: row.type, status: row.status,
        ...(typeof row.error === "string" ? { message: row.error.slice(0, 8192) } : {}),
      } })
    }
    const planner = row.type === "PLANNER_RESPONSE" && row.source === "MODEL" && row.status === "DONE"
    // A call of AGY's own tools that was not refused before the next step may have run.
    if (planner && this.#refusing) throw tuiError("the native TUI requested an unapproved tool")
    if (planner) {
      // Every completed planner step carries the tokens of its own model call.
      this.usage.inputTokens += tokens(row, "input_tokens")
      this.usage.outputTokens += tokens(row, "output_tokens")
      this.usage.cacheReadTokens += tokens(row, "cache_read_tokens")
      this.usage.steps++
    }
    if (row.tool_calls?.length) {
      if (!planner || !Array.isArray(row.tool_calls)) throw tuiError("the native TUI requested an unapproved tool")
      let clientCalls = 0
      for (const [index, call] of row.tool_calls.entries()) {
        if (!this.#allowedToolCalls.has(call?.name)) continue
        clientCalls++
        // AGY records each tool result at the following step indexes in call order.
        if (Number.isSafeInteger(row.step_index)) this.#clientToolSteps.set(row.step_index + 1 + index, this.usage.toolCalls + clientCalls)
      }
      this.#refusing += row.tool_calls.length - clientCalls
      // DONE refers to the planner step, not the turn. The MCP request may still be waiting.
      this.#reply = undefined
      if (!clientCalls) return
      // One step's thinking belongs to its first call, even when AGY sends several.
      const firstCall = this.usage.toolCalls + 1
      this.usage.toolCalls += clientCalls
      if (firstCall > this.#thinkingThrough) {
        this.#thinkingThrough = firstCall
        if (typeof row.thinking === "string" && row.thinking) this.#observer.toolThinking?.(row.thinking)
      }
      return
    }
    if (!planner || typeof row.content !== "string" || !row.content.trim()) return
    this.#reply = { text: row.content, thinking: typeof row.thinking === "string" ? row.thinking : "" }
  }

  // The completed reply with the token totals of every step in the turn.
  result() {
    if (this.#carry || !this.#reply) return undefined
    const { inputTokens, outputTokens, cacheReadTokens } = this.usage
    return { ...this.#reply, inputTokens, outputTokens, cacheReadTokens }
  }
}

function launch(agyPath, model, effort, local, pidFile, conversation) {
  // decision: use native default mode with explicit denies; not plan because
  // agy rewrites the prompt as /plan and injects planning/artifact instructions.
  const args = [agyPath, "--model", model, "--log-file", "/dev/null"]
  if (conversation) args.push("--conversation", conversation)
  if (effort) args.push("--effort", effort)
  // util-linux script creates a second session whose leader is its command
  // shell. exec preserves that PID and lets cleanup signal the entire PTY group.
  const command = `printf '%s' "$$" > ${quote(pidFile)} && exec ${args.map(quote).join(" ")}`
  return spawn(SCRIPT, ["-q", "-e", "-E", "never", "-c", command, "/dev/null"], {
    ...local, stdio: ["pipe", "pipe", "ignore"],
  })
}

async function waitClosed(closed, ms) {
  const timer = new AbortController()
  try { return await Promise.race([closed.then(() => true), delay(ms, false, { signal: timer.signal })]) }
  finally { timer.abort() }
}

async function stop(child, closed, pidFile) {
  async function signalGroup(signal) {
    try {
      const pid = Number(await fs.readFile(pidFile, "utf8"))
      if (Number.isSafeInteger(pid) && pid > 1) {
        process.kill(-pid, signal)
        return true
      }
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ESRCH") throw err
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
  child.stdin.destroy()
}

// timeoutMs bounds the time a submitted turn may go without a new transcript
// row; startup has its own shorter bounds. observer.waiting() is true while the
// bridge holds one of this turn's tool calls for the client, which is not a
// lack of progress. observer.progress receives the turn's token totals and call
// count after new rows, and observer.phase the "ready" and "submitted" milestones.
// keep leaves the private directory of a recorded turn in place on success
// or failure; the caller owns the returned conversation. resume takes it back
// and continues its native conversation with this turn.
export async function runTui(agyPath, {
  prompt, parts, model, effort, signal, timeoutMs = 120_000, env = {}, mcp, observer = {}, keep = false, resume,
}) {
  if (signal?.aborted) throw cancelled()
  if (process.platform !== "linux") throw tuiError("TUI mode requires Linux and util-linux script", 503)
  if (typeof model !== "string" || !model || typeof agyPath !== "string" || !agyPath) {
    throw tuiError("TUI mode requires an agy executable and model", 400)
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw tuiError("invalid TUI timeout", 400)
  const toolNames = bridgeToolNames(mcp)
  const allowedToolCalls = new Set(toolNames.map(bridgeModelName))
  let root, scratch, child, closed, kept, transcript
  // A redraw can arrive after paste, even if its banner was not in the startup screen window.
  const oldErrors = new Map(resume?.ptyErrors)
  const describe = () => ({ directory: root, id: transcript.id, inputs: transcript.inputs,
    ...(oldErrors.size ? { ptyErrors: [...oldErrors].slice(-16) } : {}) })
  const wake = new AbortController()
  const abort = () => wake.abort()
  signal?.addEventListener("abort", abort, { once: true })
  let problem, turnFailure
  let phase = "ready"
  let deadline
  const limit = ms => { deadline = performance.now() + ms }
  const pty = { chars: 0, pasteMode: false, deviceQueries: 0 }
  const expired = () => Object.assign(tuiError({
    ready: "the native TUI did not become ready",
    submit: "the native TUI did not accept the prompt",
    turn: "the native TUI turn made no progress",
  }[phase], 504), phase === "ready" ? { detail: { ...pty } } : {})
  const check = () => {
    if (signal?.aborted) throw cancelled()
    if (turnFailure) throw turnFailure
    if (problem) throw problem
    if (performance.now() >= deadline) throw expired()
  }
  const sleep = async ms => {
    try { await delay(Math.max(0, Math.min(ms, deadline - performance.now())), undefined, { signal: wake.signal }) }
    catch (err) { if (err.name !== "AbortError") throw err }
  }
  const pause = async ms => {
    await sleep(ms)
    check()
  }
  limit(Math.min(READY_TIMEOUT, timeoutMs))
  try {
    if (resume) root = resume.directory
    else {
      sweep().catch(() => {})
      root = await fs.mkdtemp(path.join(os.tmpdir(), ROOT_PREFIX))
      await fs.writeFile(path.join(root, OWNER_FILE), JSON.stringify(OWNER), { mode: 0o600 })
    }
    const local = await setup(root, env, mcp, toolNames)
    // AGY would start a new conversation in place of one that is gone.
    if (resume) await fs.access(transcriptFile(local.brain, resume.id)).catch(() => {
      throw tuiError("the kept native conversation is gone")
    })
    // Files of this launch alone: its PID and staged images.
    scratch = path.join(root, "launch")
    await fs.rm(scratch, { force: true, recursive: true })
    await fs.mkdir(scratch, { mode: 0o700 })
    const input = await prepareTuiInput(scratch, { prompt, parts, env: local.env })
    const text = input.expectedPrompt
    local.env = input.env
    const pidFile = path.join(scratch, "pty.pid")
    check()
    child = launch(path.resolve(agyPath), model, effort, local, pidFile, resume?.id)
    closed = new Promise(resolve => child.once("close", resolve))
    child.once("error", () => { problem ||= tuiError("could not launch the native TUI or util-linux script", 503); abort() })
    child.once("close", () => { problem ||= tuiError("the native TUI exited before a complete turn"); abort() })
    child.stdin.on("error", () => { problem ||= tuiError("could not send input to the native TUI"); abort() })
    let ready = false
    let screen = ""
    let pasted = false

    // decision: answer the startup device-attributes query as a terminal does;
    // not leave it unanswered because AGY 1.5.18 reached readiness sooner with
    // the answer. Answers stop before the paste so they never land in the prompt.
    // Its other startup queries stay unanswered, so AGY keeps the legacy key
    // encoding that the paste and Enter use.
    let answering = true
    let queryTail = ""
    child.stdout.setEncoding("utf8").on("data", chunk => {
      pty.chars += chunk.length
      if (answering) {
        const scan = queryTail + chunk
        let end = 0
        for (const match of scan.matchAll(DEVICE_QUERY)) {
          pty.deviceQueries++
          child.stdin.write(DEVICE_ANSWER)
          end = match.index + match[0].length
        }
        // A query split across chunks is at most three characters long so far.
        queryTail = scan.slice(Math.max(end, scan.length - 3))
      }
      const painted = screen + chunk
      screen = painted.slice(-8192)
      pty.pasteMode ||= screen.includes(PASTE_ON)
      if (!ready && pty.pasteMode && screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").includes(READY)) ready = true
      for (const { id, message, error } of reportedFailures(painted)) {
        // decision: compare AGY's error IDs on resume; not its error text
        // because a repaint and a fresh failure may have identical text.
        const known = id ? oldErrors.has(id) : [...oldErrors.values()].includes(message)
        if (resume && !pasted) oldErrors.set(id ?? message, message)
        else if (!known) {
          oldErrors.set(id ?? message, message)
          turnFailure ??= error
          abort()
        }
      }
    })
    while (!ready) await pause(35)
    check()
    observer.phase?.("ready")
    phase = "submit"
    // Each image attachment has its own bound inside the paste.
    limit(timeoutMs)
    answering = false
    // decision: paste via stdin, not --prompt-interactive because argv exposes
    // gateway prompts to other processes running as the same user.
    await input.paste(child.stdin, pause, () => screen.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""))
    pasted = true
    screen = ""
    limit(Math.min(SUBMIT_TIMEOUT, timeoutMs))
    transcript = new Transcript(local.brain, text, allowedToolCalls, observer, resume)
    for (;;) {
      // Read before checking the PTY error: an error can arrive with the
      // USER_INPUT row, and that row still establishes the retained turn.
      try { await transcript.read() } finally {
        if (transcript.submitted) {
          observer.phase?.("submitted")
          phase = "turn"
        }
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
    signal?.removeEventListener("abort", abort)
    try {
      if (child) await stop(child, closed, path.join(scratch, "pty.pid"))
      if (signal?.aborted) throw Object.assign(cancelled(), { conversation: kept, phase })
    } catch (err) {
      if (!err.conversation) kept = undefined
      throw err
    } finally {
      if (kept) await fs.rm(scratch, { force: true, recursive: true }).catch(() => {})
      else if (root) await fs.rm(root, { force: true, recursive: true }).catch(() => {
        throw tuiError("could not clean up the private TUI directory")
      })
    }
  }
}
