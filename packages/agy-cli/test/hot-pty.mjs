import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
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
import { Transcript, transcriptFile } from "../tui-transcript.mjs"
import {
  bridgeModelName,
  clearStagedClipboard,
  hotSessionKey,
  TuiWorkspace,
} from "../tui-workspace.mjs"
import { runTui as realRunTui } from "../tui.mjs"

if (typeof vm.SourceTextModule !== "function") {
  const child = spawnSync(
    process.execPath,
    [...process.execArgv, "--experimental-vm-modules", ...process.argv.slice(1)],
    { stdio: "inherit" },
  )
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}

const require = createRequire(import.meta.url)
const linux = { skip: process.platform !== "linux" }
const CONV_ID = "00000000-0000-0000-0000-000000000001"
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
const PNG_ALT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })

function synthetic(exports, identifier) {
  const names = Object.keys(exports).filter(name => /^[A-Za-z_$][\w$]*$/.test(name))
  return new vm.SyntheticModule(names, function init() {
    for (const name of names) this.setExport(name, exports[name])
  }, { identifier })
}

function parseScriptCommand(command) {
  const pidMatch = command.match(/>\s*'((?:[^']|'\\'')*)'\s*&&\s*exec\s+(.*)$/)
  assert.ok(pidMatch, `unexpected script command: ${command}`)
  const unquote = s => s.replaceAll("'\\''", "'")
  const pidFile = unquote(pidMatch[1])
  const argv = [...pidMatch[2].matchAll(/'((?:[^']|'\\'')*)'/g)].map(match => unquote(match[1]))
  return { pidFile, argv }
}

// Loads the real tui.mjs / tui-pty.mjs / tui-transcript.mjs / tui-workspace.mjs /
// tui-input.mjs / input-steps.mjs graph in an isolated VM so hot PTY semantics
// run deterministically on both Windows and Linux without mocking our logic.
async function createHotHarness(t, onTurn, onAttach) {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hot-harness-"))
  const selected = path.join(baseDir, "selected")
  const fakeAgy = path.join(baseDir, "fake-agy")
  await fs.mkdir(path.dirname(tokenFile(selected)), { recursive: true })
  await fs.writeFile(tokenFile(selected), "oauth-token-v1")
  await fs.writeFile(fakeAgy, "#!/bin/sh\n", { mode: 0o700 })

  let nextPid = 41_000
  const spawns = []
  const killSignals = []
  const liveProcs = new Map()
  const createdRoots = new Set()

  class FakeScriptChild extends EventEmitter {
    constructor(pid, agyPid, pidFile, argv, env, cwd) {
      super()
      this.pid = pid
      this.agyPid = agyPid
      this.pidFile = pidFile
      this.argv = argv
      this.env = env
      this.cwd = cwd
      this.stdin = new PassThrough()
      this.stdout = new PassThrough()
      this.closed = false
      this.stdin.setEncoding("utf8")
      this.inputBuffer = ""
      this.attachCount = 0
      this.turnCount = 0
      this.attachedImages = []
      liveProcs.set(agyPid, this)

      fsSync.writeFileSync(pidFile, String(agyPid))
      const convFlag = argv.indexOf("--conversation")
      this.conversationId = convFlag >= 0 ? argv[convFlag + 1] : CONV_ID
      this.brainDir = path.join(env.HOME, ".gemini", "antigravity-cli", "brain")
      this.transcriptPath = transcriptFile(this.brainDir, this.conversationId)

      this.stdin.on("data", chunk => {
        if (this.closed) return
        this.inputBuffer += chunk
        while (this.inputBuffer.startsWith("\x16")) {
          this.inputBuffer = this.inputBuffer.slice(1)
          this.#handleClipboardAttach()
        }
        const pasteEnd = this.inputBuffer.indexOf("\x1b[201~\r")
        if (pasteEnd >= 0) {
          const raw = this.inputBuffer.slice(0, pasteEnd)
          this.inputBuffer = this.inputBuffer.slice(pasteEnd + "\x1b[201~\r".length)
          if (!raw.startsWith("\x1b[200~")) {
            this.exitNow(123)
            return
          }
          const prompt = raw.slice(6)
          const images = this.attachedImages.splice(0)
          this.attachCount = 0
          this.turnCount++
          Promise.resolve(onTurn({
            proc: this,
            turn: this.turnCount,
            prompt,
            images,
            appendRow: line => {
              fsSync.mkdirSync(path.dirname(this.transcriptPath), { recursive: true })
              fsSync.appendFileSync(this.transcriptPath, line + "\n")
            },
            consumeInputSteps: () => {
              const payloadFile = path.join(this.cwd, ".agents", "input-steps.json")
              if (!fsSync.existsSync(payloadFile)) return []
              const data = JSON.parse(fsSync.readFileSync(payloadFile, "utf8"))
              fsSync.rmSync(payloadFile, { force: true })
              return (data.injectSteps ?? []).map(step => step.userMessage)
            },
            emitStdout: text => {
              if (!this.closed) this.stdout.write(text)
            },
            exitNow: code => this.exitNow(code),
          })).catch(err => {
            if (!this.closed) this.emit("error", err)
          })
        }
      })

      setImmediate(() => {
        if (this.closed) return
        this.stdout.write("\x1b[?2004h\x1b[90m? for shortcuts\x1b[m\r\n")
      })
    }

    #handleClipboardAttach() {
      if (onAttach) return onAttach(this)
      const clipDir = this.env.AGY_TUI_CLIPBOARD_DIR
      const expectedBin = clipDir ? path.join(path.dirname(clipDir), "clipboard-bin") : ""
      const hasBinInPath = Boolean(expectedBin && (this.env.PATH ?? "").startsWith(`${expectedBin}:`))
      const wlPaste = hasBinInPath ? path.join(expectedBin, "wl-paste") : ""
      const xclip = hasBinInPath ? path.join(expectedBin, "xclip") : ""
      if (!clipDir || !wlPaste || !fsSync.existsSync(wlPaste) || !fsSync.existsSync(xclip) ||
          !fsSync.existsSync(path.join(clipDir, "mime")) ||
          !fsSync.existsSync(path.join(clipDir, "image"))) {
        this.stdout.write("No image or video found in the clipboard\r\n")
        return
      }
      const mime = fsSync.readFileSync(path.join(clipDir, "mime"), "utf8").trim()
      const data = fsSync.readFileSync(path.join(clipDir, "image")).toString("base64")
      this.attachedImages.push({ mime, data })
      this.attachCount++
      if (this.attachCount === 1) {
        this.stdout.write("▸ 📎 1 media attached (clipboard, 71 B, image/png)  (ctrl+o to expand)\r\n")
      } else if (this.attachCount === 2 || this.attachCount === 10) {
        // AGY 1.5.30 repaints the suffix when the row changes width.
        this.stdout.write(`\r\x1b[2A\x1b[5C\x1b[K\x1b[37m${this.attachCount} media att`)
        setImmediate(() => this.stdout.write("ached  (ctrl+o to expand)\x1b[m\n\n"))
      } else if (this.attachCount === 11) {
        this.stdout.write("\x1b[2A\x1b[6C\x1b[37m1\x1b[m\n\n")
      } else {
        this.stdout.write("\x1b[2A\x1b[5")
        setImmediate(() => this.stdout.write(`C\x1b[37m${this.attachCount}\x1b[m\n\n`))
      }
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

  const fakeProcess = new Proxy(process, {
    get(target, prop) {
      if (prop === "platform") return "linux"
      if (prop === "kill") {
        return (pid, signal) => {
          killSignals.push({ target: pid, signal })
          const groupPid = pid < 0 ? -pid : pid
          const proc = liveProcs.get(groupPid)
          if (!proc || proc.closed) {
            throw Object.assign(new Error("ESRCH"), { code: "ESRCH" })
          }
          if (signal !== 0) proc.exitNow(null, signal)
          return true
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  const fsPromisesOverride = {
    ...fs,
    async mkdtemp(prefix) {
      const created = await fs.mkdtemp(prefix)
      createdRoots.add(created)
      return created
    },
    async symlink(target, linkPath) {
      try {
        return await fs.symlink(target, linkPath)
      } catch (err) {
        // Windows hosts without Developer Mode reject symlinks with EPERM;
        // write a marker file only inside the isolated harness so image tests run.
        if (process.platform === "win32" && err.code === "EPERM") {
          await fs.writeFile(linkPath, `symlink:${target}`)
          return
        }
        throw err
      }
    },
  }

  const overrides = {
    "node:child_process": {
      spawn(file, args, opts) {
        assert.equal(file, "/usr/bin/script")
        const command = args[args.indexOf("-c") + 1]
        const { pidFile, argv } = parseScriptCommand(command)
        const scriptPid = nextPid++
        const agyPid = nextPid++
        const proc = new FakeScriptChild(scriptPid, agyPid, pidFile, argv, opts.env, opts.cwd)
        spawns.push(proc)
        return proc
      },
    },
    "node:fs/promises": fsPromisesOverride,
  }

  const RUNTIME = "agy-hot-harness:runtime"
  const PRELUDE = `import { process } from "${RUNTIME}";\n`
  const cache = new Map([
    [RUNTIME, synthetic({ process: fakeProcess }, RUNTIME)],
  ])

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

  const tuiUrl = new URL("../tui.mjs", import.meta.url).href
  const root = moduleAt(tuiUrl)
  await root.link((specifier, ref) =>
    moduleAt(specifier.startsWith(".") ? new URL(specifier, ref.identifier).href : specifier),
  )
  await root.evaluate()

  t.after(async () => {
    for (const proc of [...liveProcs.values()]) proc.exitNow(0)
    for (const dir of createdRoots) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
    await fs.rm(baseDir, { recursive: true, force: true }).catch(() => {})
  })

  const baseEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: selected }
  return {
    runTui: root.namespace.runTui,
    baseDir,
    selected,
    fakeAgy,
    baseEnv,
    spawns,
    killSignals,
    liveProcs,
  }
}

// --- Unit tests (real modules, Windows + Linux) ---

test("Transcript verifies multi-step inputSteps in order, gates submitted, flags partialSubmission, and resumes hot offsets", async t => {
  const brain = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hot-transcript-"))
  t.after(() => fs.rm(brain, { recursive: true, force: true }))
  const file = transcriptFile(brain, CONV_ID)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const allowed = new Set([bridgeModelName("echo")])

  const step1 = "\n  first chunk with leading/trailing spaces  \n"
  const step2 = "second chunk\twith tab\n"
  const transcript = new Transcript(brain, "Read parts.", allowed, {}, undefined, [step1, step2])

  // Step 0 (USER_EXPLICIT) alone does not submit the turn.
  await fs.writeFile(file, row("USER_INPUT", "DONE", {
    source: "USER_EXPLICIT",
    content: "<USER_REQUEST>\nRead parts.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
  }) + "\n")
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.submitted, false)
  assert.equal(transcript.partialSubmission, true)
  assert.equal(transcript.inputs, 1)

  // Step 1 (SYSTEM_SDK) preserves leading/trailing whitespace verbatim and still does not submit.
  await fs.appendFile(file, row("USER_INPUT", "DONE", {
    source: "SYSTEM_SDK",
    content: `<USER_REQUEST>\n${step1}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`,
  }) + "\n")
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.submitted, false)
  assert.equal(transcript.partialSubmission, true)
  assert.equal(transcript.inputs, 2)

  // Step 2 (SYSTEM_SDK) completes submission and records cumulative inputs = 3.
  await fs.appendFile(file, [
    row("USER_INPUT", "DONE", {
      source: "SYSTEM_SDK",
      content: `<USER_REQUEST>\n${step2.replaceAll("\t", "    ")}\n</USER_REQUEST>`,
    }),
    row("PLANNER_RESPONSE", "DONE", {
      source: "MODEL", content: "all parts received", input_tokens: 10, output_tokens: 4, cache_read_tokens: 2,
    }),
  ].join("\n") + "\n")
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.submitted, true)
  assert.equal(transcript.partialSubmission, false)
  assert.equal(transcript.inputs, 3)
  assert.deepEqual(transcript.result(), {
    text: "all parts received", thinking: "", inputTokens: 10, outputTokens: 4, cacheReadTokens: 2,
  })
  const turn1Offset = transcript.offset
  assert.ok(turn1Offset > 0)

  // Hot turn 2 resumes directly from turn1Offset with fresh usage and fresh client tool ordinals.
  const recorded = []
  const returned = new Map([[1, { isError: false }]])
  const hotTurn = new Transcript(brain, "Hot follow-up", allowed, {
    toolReturned: ordinal => returned.get(ordinal),
    toolRecorded: ordinal => recorded.push(ordinal),
  }, { id: CONV_ID, inputs: 3, offset: turn1Offset })
  assert.equal(await hotTurn.read(), false)
  await fs.appendFile(file, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nHot follow-up\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", {
      step_index: 20, source: "MODEL", input_tokens: 3, output_tokens: 1, cache_read_tokens: 1,
      tool_calls: [{ name: "mcp_bridge_echo" }],
    }),
    row("GENERIC", "DONE", { step_index: 21, source: "MODEL" }),
    row("PLANNER_RESPONSE", "DONE", {
      step_index: 22, source: "MODEL", content: "hot reply", input_tokens: 2, output_tokens: 2, cache_read_tokens: 0,
    }),
  ].join("\n") + "\n")
  assert.equal(await hotTurn.read(), true)
  assert.equal(hotTurn.submitted, true)
  assert.equal(hotTurn.inputs, 4)
  assert.deepEqual(recorded, [1])
  assert.deepEqual(hotTurn.result(), {
    text: "hot reply", thinking: "", inputTokens: 5, outputTokens: 3, cacheReadTokens: 1,
  })

  // Partial submission followed by wrong source or premature PLANNER_RESPONSE fails immediately with partialSubmission=true.
  const partialFile = transcriptFile(brain, "00000000-0000-0000-0000-000000000002")
  await fs.mkdir(path.dirname(partialFile), { recursive: true })
  await fs.writeFile(partialFile, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nPrompt\n</USER_REQUEST>" }),
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nchunk-a\n</USER_REQUEST>" }),
  ].join("\n") + "\n")
  const wrongSource = new Transcript(brain, "Prompt", allowed, {}, { id: "00000000-0000-0000-0000-000000000002", inputs: 0 }, ["chunk-a"])
  await assert.rejects(wrongSource.read(), { statusCode: 502 })
  assert.equal(wrongSource.submitted, false)
  assert.equal(wrongSource.partialSubmission, true)
  assert.equal(wrongSource.inputs, 1)

  await fs.writeFile(partialFile, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nPrompt\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "answered too early" }),
  ].join("\n") + "\n")
  const earlyPlanner = new Transcript(brain, "Prompt", allowed, {}, { id: "00000000-0000-0000-0000-000000000002", inputs: 0 }, ["chunk-a"])
  await assert.rejects(earlyPlanner.read(), { statusCode: 502 })
  assert.equal(earlyPlanner.submitted, false)
  assert.equal(earlyPlanner.partialSubmission, true)
})

test("TuiWorkspace writes inheritCustomizations conditionally, cleans stale input-steps, and keys hot compatibility strictly", async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hot-ws-"))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const homeA = path.join(tmp, "home-a")
  const homeB = path.join(tmp, "home-b")
  await fs.mkdir(path.dirname(tokenFile(homeA)), { recursive: true })
  await fs.mkdir(path.dirname(tokenFile(homeB)), { recursive: true })
  await fs.writeFile(tokenFile(homeA), "token-a-1")
  await fs.writeFile(tokenFile(homeB), "token-b-1")

  const ws = new TuiWorkspace()
  t.after(() => ws.root && fs.rm(ws.root, { recursive: true, force: true }))
  const local1 = await ws.prepare({ HOME: homeA }, undefined, [], "main", true)
  const agentPath = path.join(local1.cwd, ".agents", "agents", "main", "agent.md")
  assert.match(await fs.readFile(agentPath, "utf8"), /\ninheritCustomizations: true\n/)
  const staleSteps = path.join(local1.cwd, ".agents", "input-steps.json")
  await fs.writeFile(staleSteps, "{}")

  // Next prepare on the resumed workspace without inputSteps resets inheritCustomizations to false and removes stale payload.
  const resumedWs = new TuiWorkspace({ directory: ws.root })
  const local2 = await resumedWs.prepare({ HOME: homeA }, undefined, [], "main", false)
  assert.equal(local2.cwd, local1.cwd)
  assert.match(await fs.readFile(agentPath, "utf8"), /\ninheritCustomizations: false\n/)
  await assert.rejects(fs.stat(staleSteps), { code: "ENOENT" })

  // Hot cleanup preserves launch/ while kept.live is active, then drops launch/ once live is absent.
  const { scratch } = await ws.prepareLaunch()
  const clipRoot = path.join(scratch, "clip")
  await fs.mkdir(path.join(clipRoot, "clipboard-data"), { recursive: true })
  await fs.writeFile(path.join(clipRoot, "clipboard-data", "image"), "bytes")
  await fs.writeFile(path.join(clipRoot, "clipboard-data", "mime"), "image/png\n")
  await clearStagedClipboard(clipRoot)
  await assert.rejects(fs.stat(path.join(clipRoot, "clipboard-data", "image")), { code: "ENOENT" })
  await ws.cleanup({ directory: ws.root, live: {} })
  await fs.stat(scratch)
  await ws.cleanup({ directory: ws.root })
  await assert.rejects(fs.stat(scratch), { code: "ENOENT" })
  await fs.stat(ws.root)

  const base = {
    root: ws.root,
    clipRoot,
    agyPath: "/usr/local/bin/agy",
    model: "gemini-3-pro",
    effort: "medium",
    agent: "main",
    env: { HOME: homeA, PATH: "/usr/bin", DISPLAY: ":0", ANTIGRAVITY_GEMINI_DIR: "/ignored" },
    mcp: { port: 45123, token: "tok-1", tools: [{ name: "echo", inputSchema: { type: "object" } }] },
  }
  const keyBase = await hotSessionKey(base)
  // Overridden/stripped keys do not break hot compatibility.
  assert.equal(await hotSessionKey({
    ...base,
    env: { HOME: homeA, PATH: "/usr/bin", DISPLAY: ":99", WAYLAND_SOCKET: "s", ANTIGRAVITY_GEMINI_DIR: "/other" },
  }), keyBase)
  // Every incompatible dimension produces a distinct key.
  assert.notEqual(await hotSessionKey({ ...base, mcp: { ...base.mcp, token: "tok-2" } }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, mcp: { ...base.mcp, port: 45124 } }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, mcp: { ...base.mcp, tools: [{ name: "echo", description: "changed", inputSchema: { type: "object" } }] } }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, mcp: undefined }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, model: "gemini-4-argon" }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, effort: "high" }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, agent: null }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, agyPath: "/opt/agy" }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, env: { ...base.env, HTTP_PROXY: "http://127.0.0.1:8080" } }), keyBase)
  assert.notEqual(await hotSessionKey({ ...base, env: { ...base.env, HOME: homeB } }), keyBase)
  await fs.writeFile(tokenFile(homeA), "token-a-rotated")
  assert.notEqual(await hotSessionKey(base), keyBase)
})

// --- Isolated VM end-to-end hot PTY tests (run on Windows and Linux) ---

test("runTui preserves default non-hot behavior and never keeps a live process when keep is false", async t => {
  const h = await createHotHarness(t, ({ prompt, appendRow }) => {
    appendRow(row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))
    appendRow(row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "ok", input_tokens: 4, output_tokens: 1, cache_read_tokens: 0 }))
  })

  const keptCold = await h.runTui(h.fakeAgy, {
    prompt: "Cold keep.", model: "chosen-model", env: h.baseEnv, keep: true, timeoutMs: 3000,
  })
  assert.equal(keptCold.text, "ok")
  assert.equal(keptCold.conversation.live, undefined)
  assert.equal(h.liveProcs.size, 0)
  await assert.rejects(fs.stat(path.join(keptCold.conversation.directory, "launch")), { code: "ENOENT" })

  const unkeptHot = await h.runTui(h.fakeAgy, {
    prompt: "Unkept hot.", model: "chosen-model", env: h.baseEnv, keep: false, hot: true, timeoutMs: 3000,
  })
  assert.equal(unkeptHot.text, "ok")
  assert.equal(unkeptHot.conversation, undefined)
  assert.equal(h.liveProcs.size, 0)
})

test("hot reuse keeps the same PID without spawning or rewriting workspace, resets usage/observer per turn, and close() evicts without deleting the conversation", async t => {
  let turnIndex = 0
  let releaseToolResult
  const h = await createHotHarness(t, async ({ turn, prompt, appendRow }) => {
    turnIndex++
    appendRow(row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))
    if (turnIndex === 2) {
      appendRow(row("PLANNER_RESPONSE", "DONE", {
        step_index: 10, source: "MODEL", thinking: "tool thought", input_tokens: 5, output_tokens: 2, cache_read_tokens: 1,
        tool_calls: [{ name: "mcp_bridge_echo" }],
      }))
      await new Promise(resolve => { releaseToolResult = resolve })
      appendRow(row("GENERIC", "DONE", { step_index: 11, source: "MODEL" }))
      appendRow(row("PLANNER_RESPONSE", "DONE", {
        step_index: 12, source: "MODEL", content: `reply-${turn}-${prompt}`, thinking: "turn-2-final",
        input_tokens: 6, output_tokens: 3, cache_read_tokens: 2,
      }))
      return
    }
    appendRow(row("PLANNER_RESPONSE", "DONE", {
      source: "MODEL", content: `reply-${turn}-${prompt}`, input_tokens: turnIndex * 3, output_tokens: turnIndex, cache_read_tokens: 1,
    }))
  })

  const mcp = { port: 45111, token: "shared-token", tools: [{ name: "echo", inputSchema: { type: "object" } }] }
  const first = await h.runTui(h.fakeAgy, {
    prompt: "Turn one", model: "chosen-model", effort: "medium", env: h.baseEnv, mcp, keep: true, hot: true, timeoutMs: 3000,
  })
  assert.equal(h.spawns.length, 1)
  assert.equal(first.conversation.inputs, 1)
  assert.ok(first.conversation.live)
  assert.equal(first.conversation.live.alive, true)
  assert.equal(first.conversation.live.pid, h.spawns[0].agyPid)
  const firstPid = first.conversation.live.pid

  // Sentinel inside work/ and settings.json mtime prove workspace is not rewritten on hot reuse.
  const settingsPath = path.join(first.conversation.directory, "home", ".gemini", "antigravity-cli", "settings.json")
  const sentinelPath = path.join(first.conversation.directory, "work", "AGENTS.md")
  await fs.writeFile(sentinelPath, "untouched-marker")
  const settingsBefore = (await fs.stat(settingsPath)).mtimeMs

  const phases = []
  const progress = []
  const toolThinking = []
  const toolRecorded = []
  let checkSubmitted = null
  let waiting = true
  const secondPromise = h.runTui(h.fakeAgy, {
    prompt: "Turn two", model: "chosen-model", effort: "medium", env: h.baseEnv, mcp, keep: true, hot: true,
    resume: first.conversation, timeoutMs: 3000,
    observer: {
      phase: name => phases.push(name),
      progress: usage => progress.push(usage),
      waiting: () => waiting,
      toolOutput: (_, output) => toolThinking.push(output.thinking),
      toolReturned: ordinal => (ordinal === 1 ? { isError: false } : undefined),
      toolRecorded: ordinal => toolRecorded.push(ordinal),
      submissionCheck: fn => { checkSubmitted = fn },
    },
  })

  while (!releaseToolResult) await delay(10)
  assert.equal(typeof checkSubmitted, "function")
  assert.equal(await checkSubmitted(), true)
  waiting = false
  releaseToolResult()
  const second = await secondPromise

  assert.equal(h.spawns.length, 1, "hot reuse must not spawn a new process")
  assert.equal(second.conversation.live, first.conversation.live)
  assert.equal(second.conversation.live.pid, firstPid)
  assert.equal(second.conversation.inputs, 2)
  assert.equal(second.text, "reply-2-Turn two")
  assert.equal(second.thinking, "turn-2-final")
  assert.equal(second.inputTokens, 11)
  assert.equal(second.outputTokens, 5)
  assert.equal(second.cacheReadTokens, 3)
  assert.deepEqual(phases, ["ready", "submitted"])
  assert.deepEqual(toolThinking, ["tool thought"])
  assert.deepEqual(toolRecorded, [1])
  assert.equal(checkSubmitted, null)
  assert.equal(progress.at(-1).toolCalls, 1)
  assert.equal(await fs.readFile(sentinelPath, "utf8"), "untouched-marker")
  assert.equal((await fs.stat(settingsPath)).mtimeMs, settingsBefore)

  // Explicit eviction closes the live process and removes launch/, leaving the kept conversation intact.
  const signalsBefore = h.killSignals.length
  await second.conversation.live.close()
  await second.conversation.live.closed
  assert.equal(second.conversation.live.alive, false)
  assert.equal(h.liveProcs.size, 0)
  assert.ok(h.killSignals.slice(signalsBefore).some(s => s.target === -firstPid && s.signal === "SIGTERM"))
  await assert.rejects(fs.stat(path.join(second.conversation.directory, "launch")), { code: "ENOENT" })
  await fs.stat(path.join(second.conversation.directory, "home"))
  const signalsAfterClose = h.killSignals.length
  await second.conversation.live.close()
  assert.equal(h.killSignals.length, signalsAfterClose, "close() must be idempotent")

  // Next resume after eviction falls back to cold --conversation launch with a new PID,
  // and closeSync() kills the live process group synchronously for host exit hooks.
  const third = await h.runTui(h.fakeAgy, {
    prompt: "Turn three", model: "chosen-model", effort: "medium", env: h.baseEnv, mcp, keep: true, hot: true,
    resume: second.conversation, timeoutMs: 3000,
  })
  const thirdPid = third.conversation.live.pid
  assert.equal(h.spawns.length, 2)
  assert.notEqual(thirdPid, firstPid)
  assert.equal(third.conversation.inputs, 3)
  assert.ok(h.spawns[1].argv.includes("--conversation"))
  const syncSignalsBefore = h.killSignals.length
  third.conversation.live.closeSync()
  assert.equal(third.conversation.live.alive, false)
  assert.ok(h.killSignals.slice(syncSignalsBefore).some(s => s.target === -thirdPid && s.signal === "SIGKILL"))
  await third.conversation.live.closed
  await assert.rejects(fs.stat(path.join(third.conversation.directory, "launch")), { code: "ENOENT" })
  await fs.stat(path.join(third.conversation.directory, "home"))
  const syncSignalsAfter = h.killSignals.length
  third.conversation.live.closeSync()
  await third.conversation.live.close()
  assert.equal(h.killSignals.length, syncSignalsAfter, "closeSync() followed by close() must not signal again")
})

test("hot reuse supports images from a text-only first turn and across consecutive image turns", async t => {
  const seenImages = []
  const h = await createHotHarness(t, ({ prompt, images, appendRow }) => {
    seenImages.push(images)
    appendRow(row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))
    appendRow(row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: `images:${images.length}`, input_tokens: 2, output_tokens: 1, cache_read_tokens: 0 }))
  })

  const first = await h.runTui(h.fakeAgy, {
    prompt: "Text first.", model: "chosen-model", env: h.baseEnv, keep: true, hot: true, timeoutMs: 3000,
  })
  const second = await h.runTui(h.fakeAgy, {
    parts: [{ type: "text", text: "One image." }, { type: "image", mimeType: "image/png", data: PNG_1X1 }],
    model: "chosen-model", env: h.baseEnv, keep: true, hot: true, resume: first.conversation, timeoutMs: 3000,
  })
  assert.equal(h.spawns.length, 1)
  assert.equal(second.text, "images:1")
  assert.equal(second.conversation.live.pid, first.conversation.live.pid)
  const clipDataDir = path.join(first.conversation.directory, "launch", "clip", "clipboard-data")
  await assert.rejects(fs.stat(path.join(clipDataDir, "image")), { code: "ENOENT" })

  const batch = Array.from({ length: 11 }, (_, i) => i % 2 ? PNG_1X1 : PNG_ALT)
  const third = await h.runTui(h.fakeAgy, {
    parts: [
      { type: "text", text: "Eleven images." },
      ...batch.map(data => ({ type: "image", mimeType: "image/png", data })),
    ],
    model: "chosen-model", env: h.baseEnv, keep: true, hot: true, resume: second.conversation, timeoutMs: 3000,
  })
  assert.equal(h.spawns.length, 1)
  assert.equal(third.text, "images:11")
  assert.deepEqual(seenImages.map(list => list.map(item => item.data)), [[], [PNG_1X1], batch])
  await assert.rejects(fs.stat(path.join(clipDataDir, "image")), { code: "ENOENT" })
  await third.conversation.live.close()
})

for (const [reason, statusCode] of [["clipboard rejection", 502], ["exit", 502], ["abort", 499], ["deadline", 504]]) {
  test(`image paste stops before submitting on ${reason}`, async t => {
    const controller = new AbortController()
    const h = await createHotHarness(t, assert.fail, proc => {
      // An unrelated count must not allow the prompt through.
      proc.stdout.write("\r11 media attached  (ctrl+o to expand)\n")
      setImmediate(() => {
        if (reason === "clipboard rejection") proc.stdout.write("No image or video found in the clipboard\r\n")
        if (reason === "exit") proc.exitNow(1)
        if (reason === "abort") controller.abort()
      })
    })
    await assert.rejects(h.runTui(h.fakeAgy, {
      parts: [{ type: "text", text: "Wait for image." }, { type: "image", mimeType: "image/png", data: PNG_1X1 }],
      model: "chosen-model", env: h.baseEnv, signal: controller.signal, timeoutMs: reason === "deadline" ? 500 : 3000,
    }), { statusCode, phase: "submit" })
    assert.equal(h.spawns[0].turnCount, 0)
    assert.equal(h.liveProcs.size, 0)
  })
}

test("incompatible token, tools, env, identity, selection, or hot:false closes live and falls back to cold resume", async t => {
  const h = await createHotHarness(t, ({ prompt, appendRow }) => {
    appendRow(row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))
    appendRow(row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: `ok:${prompt}`, input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }))
  })
  const mcpA = { port: 45200, token: "tok-a", tools: [{ name: "echo", inputSchema: { type: "object" } }] }
  let current = await h.runTui(h.fakeAgy, {
    prompt: "Seed", model: "chosen-model", effort: "medium", env: h.baseEnv, mcp: mcpA, keep: true, hot: true, timeoutMs: 3000,
  })
  let expectedSpawns = 1

  const cases = [
    ["changed token", { mcp: { ...mcpA, token: "tok-b" } }],
    ["changed tool schema", { mcp: { ...mcpA, token: "tok-b", tools: [{ name: "echo", description: "v2", inputSchema: { type: "object" } }] } }],
    ["changed env", { mcp: { ...mcpA, token: "tok-b", tools: [{ name: "echo", description: "v2", inputSchema: { type: "object" } }] }, env: { ...h.baseEnv, HTTP_PROXY: "http://127.0.0.1:9999" } }],
    ["changed effort", { mcp: { ...mcpA, token: "tok-b", tools: [{ name: "echo", description: "v2", inputSchema: { type: "object" } }] }, env: { ...h.baseEnv, HTTP_PROXY: "http://127.0.0.1:9999" }, effort: "high" }],
  ]
  for (const [label, overrides] of cases) {
    const prevLive = current.conversation.live
    const next = await h.runTui(h.fakeAgy, {
      prompt: label, model: "chosen-model", effort: "medium", env: h.baseEnv, mcp: mcpA,
      keep: true, hot: true, resume: current.conversation, timeoutMs: 3000, ...overrides,
    })
    expectedSpawns++
    assert.equal(h.spawns.length, expectedSpawns, `${label} must cold-resume`)
    assert.equal(prevLive.alive, false, `${label} must close previous live process`)
    assert.notEqual(next.conversation.live.pid, prevLive.pid)
    current = next
  }

  // Rotating the selected account token file invalidates identity compatibility.
  await fs.writeFile(tokenFile(h.selected), "oauth-token-v2")
  const prevIdentityLive = current.conversation.live
  const afterRotate = await h.runTui(h.fakeAgy, {
    prompt: "rotated", model: "chosen-model", effort: "high",
    env: { ...h.baseEnv, HTTP_PROXY: "http://127.0.0.1:9999" },
    mcp: { ...mcpA, token: "tok-b", tools: [{ name: "echo", description: "v2", inputSchema: { type: "object" } }] },
    keep: true, hot: true, resume: current.conversation, timeoutMs: 3000,
  })
  expectedSpawns++
  assert.equal(h.spawns.length, expectedSpawns)
  assert.equal(prevIdentityLive.alive, false)

  // Calling hot:false closes the live process and returns no live handle.
  const coldOnly = await h.runTui(h.fakeAgy, {
    prompt: "cold-only", model: "chosen-model", effort: "high",
    env: { ...h.baseEnv, HTTP_PROXY: "http://127.0.0.1:9999" },
    mcp: { ...mcpA, token: "tok-b", tools: [{ name: "echo", description: "v2", inputSchema: { type: "object" } }] },
    keep: true, hot: false, resume: afterRotate.conversation, timeoutMs: 3000,
  })
  assert.equal(afterRotate.conversation.live.alive, false)
  assert.equal(coldOnly.conversation.live, undefined)
  assert.equal(h.liveProcs.size, 0)
})

test("idle process exit and idle error banner degrade cleanly to cold resume without signaling exited PIDs", async t => {
  const h = await createHotHarness(t, ({ prompt, appendRow }) => {
    appendRow(row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))
    appendRow(row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: `ok:${prompt}`, input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }))
  })

  const first = await h.runTui(h.fakeAgy, {
    prompt: "First", model: "chosen-model", env: h.baseEnv, keep: true, hot: true, timeoutMs: 3000,
  })
  const firstPid = first.conversation.live.pid
  const signalsBefore = h.killSignals.length
  h.spawns[0].exitNow(1)
  await first.conversation.live.closed
  assert.equal(first.conversation.live.alive, false)
  assert.equal(h.killSignals.length, signalsBefore, "already-exited process must not be signaled")
  await assert.rejects(fs.stat(path.join(first.conversation.directory, "launch")), { code: "ENOENT" })

  const second = await h.runTui(h.fakeAgy, {
    prompt: "After idle exit", model: "chosen-model", env: h.baseEnv, keep: true, hot: true,
    resume: first.conversation, timeoutMs: 3000,
  })
  assert.equal(h.spawns.length, 2)
  assert.notEqual(second.conversation.live.pid, firstPid)
  assert.equal(second.conversation.inputs, 2)

  // An error banner arriving during idle marks the live process unhealthy and triggers cold fallback.
  h.spawns[1].stdout.write("\x1b[31m⚠ Error: idle connection lost\x1b[m\r\n\x1b[90mError ID: dead-beef\x1b[m\r\n")
  await delay(10)
  assert.equal(second.conversation.live.alive, false)
  const third = await h.runTui(h.fakeAgy, {
    prompt: "After idle error", model: "chosen-model", env: h.baseEnv, keep: true, hot: true,
    resume: second.conversation, timeoutMs: 3000,
  })
  assert.equal(h.spawns.length, 3)
  assert.equal(third.conversation.inputs, 3)
  await third.conversation.live.close()
})

test("hot turn errors, aborts, and concurrent busy calls stop cleanly and never return a live handle on failure", async t => {
  let mode = "ok"
  let holdTurn
  const h = await createHotHarness(t, async ({ prompt, appendRow, emitStdout, exitNow }) => {
    if (mode === "crash-before-submit") {
      exitNow(1)
      return
    }
    appendRow(row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))
    if (mode === "banner-after-submit") {
      emitStdout("\x1b[31m⚠ agent executor error: Error 500 boom\x1b[m\r\n")
      return
    }
    if (mode === "hold") {
      await new Promise(resolve => { holdTurn = resolve })
      return
    }
    appendRow(row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "ok", input_tokens: 1, output_tokens: 1, cache_read_tokens: 0 }))
  })

  // Error banner after submit on hot turn stops live PTY and retains conversation without live.
  const s1 = await h.runTui(h.fakeAgy, {
    prompt: "Seed 1", model: "chosen-model", env: h.baseEnv, keep: true, hot: true, timeoutMs: 3000,
  })
  mode = "banner-after-submit"
  await assert.rejects(h.runTui(h.fakeAgy, {
    prompt: "Fail 2", model: "chosen-model", env: h.baseEnv, keep: true, hot: true, resume: s1.conversation, timeoutMs: 3000,
  }), err => {
    assert.equal(err.statusCode, 500)
    assert.equal(err.conversation.inputs, 2)
    assert.equal(err.conversation.live, undefined)
    return true
  })
  assert.equal(s1.conversation.live.alive, false)
  assert.equal(h.liveProcs.size, 0)

  // Concurrent busy call gets 409; abort stops live PTY and never returns live.
  mode = "ok"
  const s2 = await h.runTui(h.fakeAgy, {
    prompt: "Seed 2", model: "chosen-model", env: h.baseEnv, keep: true, hot: true, timeoutMs: 3000,
  })
  mode = "hold"
  const controller = new AbortController()
  const inflight = h.runTui(h.fakeAgy, {
    prompt: "Held", model: "chosen-model", env: h.baseEnv, keep: true, hot: true,
    resume: s2.conversation, signal: controller.signal, timeoutMs: 3000,
  })
  while (!holdTurn) await delay(10)
  await assert.rejects(h.runTui(h.fakeAgy, {
    prompt: "Concurrent", model: "chosen-model", env: h.baseEnv, keep: true, hot: true,
    resume: s2.conversation, timeoutMs: 3000,
  }), { statusCode: 409 })
  controller.abort()
  await assert.rejects(inflight, err => {
    assert.equal(err.statusCode, 499)
    assert.equal(err.conversation.live, undefined)
    return true
  })
  assert.equal(s2.conversation.live.alive, false)
  assert.equal(h.liveProcs.size, 0)

  // Crash before submit removes directory and returns no conversation.
  mode = "ok"
  const s3 = await h.runTui(h.fakeAgy, {
    prompt: "Seed 3", model: "chosen-model", env: h.baseEnv, keep: true, hot: true, timeoutMs: 3000,
  })
  mode = "crash-before-submit"
  await assert.rejects(h.runTui(h.fakeAgy, {
    prompt: "Crash", model: "chosen-model", env: h.baseEnv, keep: true, hot: true, resume: s3.conversation, timeoutMs: 3000,
  }), err => {
    assert.equal(err.statusCode, 502)
    assert.equal(err.conversation, undefined)
    return true
  })
  await assert.rejects(fs.stat(s3.conversation.directory), { code: "ENOENT" })
})

test("inputSteps stages hook before launch, keeps hot on small follow-up, cold-resumes on new inputSteps, and flags partialSubmission with noRetry", async t => {
  let behavior = "complete"
  let releaseStep2
  const h = await createHotHarness(t, async ({ prompt, appendRow, consumeInputSteps }) => {
    appendRow(row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }))
    const injected = consumeInputSteps()
    if (behavior === "partial-fail") {
      appendRow(row("USER_INPUT", "DONE", { source: "SYSTEM_SDK", content: `<USER_REQUEST>\n${injected[0]}\n</USER_REQUEST>` }))
      appendRow(row("PLANNER_RESPONSE", "CANCELED", { source: "MODEL", error: "cut mid-steps" }))
      return
    }
    if (behavior === "staged-check" && injected.length === 2) {
      appendRow(row("USER_INPUT", "DONE", { source: "SYSTEM_SDK", content: `<USER_REQUEST>\n${injected[0]}\n</USER_REQUEST>` }))
      await new Promise(resolve => { releaseStep2 = resolve })
      appendRow(row("USER_INPUT", "DONE", { source: "SYSTEM_SDK", content: `<USER_REQUEST>\n${injected[1]}\n</USER_REQUEST>` }))
    } else {
      for (const step of injected) {
        appendRow(row("USER_INPUT", "DONE", { source: "SYSTEM_SDK", content: `<USER_REQUEST>\n${step}\n</USER_REQUEST>` }))
      }
    }
    appendRow(row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: `steps:${injected.length}`, input_tokens: 5, output_tokens: 2, cache_read_tokens: 0 }))
  })

  // Cold start with inputSteps: inheritCustomizations: true, staged hook, submitted only after last step.
  behavior = "staged-check"
  const phases = []
  let checkSubmitted = null
  const firstPromise = h.runTui(h.fakeAgy, {
    prompt: "Synthetic header.",
    inputSteps: ["Part 1\n", "  Part 2  "],
    model: "chosen-model", env: h.baseEnv, keep: true, hot: true, timeoutMs: 3000,
    observer: {
      phase: name => phases.push(name),
      submissionCheck: fn => { checkSubmitted = fn },
    },
  })
  while (!releaseStep2) await delay(10)
  assert.equal(typeof checkSubmitted, "function")
  assert.equal(await checkSubmitted(), false, "submissionCheck must reject tools before all inputSteps are recorded")
  assert.deepEqual(phases, ["ready"])
  releaseStep2()
  const first = await firstPromise
  assert.equal(first.text, "steps:2")
  assert.equal(first.conversation.inputs, 3)
  assert.deepEqual(phases, ["ready", "submitted"])
  const agentMd = await fs.readFile(path.join(first.conversation.directory, "work", ".agents", "agents", "main", "agent.md"), "utf8")
  assert.match(agentMd, /\ninheritCustomizations: true\n/)

  // Small follow-up without inputSteps stays hot on the same PID.
  behavior = "complete"
  const second = await h.runTui(h.fakeAgy, {
    prompt: "Small increment.", model: "chosen-model", env: h.baseEnv, keep: true, hot: true,
    resume: first.conversation, timeoutMs: 3000,
  })
  assert.equal(h.spawns.length, 1)
  assert.equal(second.conversation.live.pid, first.conversation.live.pid)
  assert.equal(second.conversation.inputs, 4)

  // Rare long increment with inputSteps closes live and cold-resumes with a newly staged hook.
  const third = await h.runTui(h.fakeAgy, {
    prompt: "Long increment header.", inputSteps: ["Large chunk."],
    model: "chosen-model", env: h.baseEnv, keep: true, hot: true, resume: second.conversation, timeoutMs: 3000,
  })
  assert.equal(h.spawns.length, 2)
  assert.equal(second.conversation.live.alive, false)
  assert.notEqual(third.conversation.live.pid, second.conversation.live.pid)
  assert.equal(third.conversation.inputs, 6)
  await third.conversation.live.close()

  // Partial inputSteps failure sets partialSubmission: true, noRetry: true, never emits submitted, and removes dir.
  behavior = "partial-fail"
  const failedPhases = []
  let createdDir
  await assert.rejects(h.runTui(h.fakeAgy, {
    prompt: "Partial header.", inputSteps: ["Chunk 1", "Chunk 2"],
    model: "chosen-model", env: h.baseEnv, keep: true, hot: true, timeoutMs: 3000,
    observer: { phase: name => failedPhases.push(name) },
  }), err => {
    createdDir = h.spawns.at(-1).env.HOME
    assert.equal(err.statusCode, 502)
    assert.equal(err.phase, "submit")
    assert.equal(err.partialSubmission, true)
    assert.equal(err.noRetry, true)
    assert.equal(err.conversation, undefined)
    return true
  })
  assert.deepEqual(failedPhases, ["ready"])
  await assert.rejects(fs.stat(createdDir), { code: "ENOENT" })
})

// --- Real Linux /usr/bin/script PTY test ---

test("real Linux PTY supports hot multi-turn reuse, live image paste, token fallback, inputSteps hook, and close() eviction", linux, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-hot-linux-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const selected = path.join(dir, "selected")
  await fs.mkdir(path.dirname(tokenFile(selected)), { recursive: true })
  await fs.writeFile(tokenFile(selected), "linux-token-v1")
  const spawnsFile = path.join(dir, "spawns.jsonl")
  const shQuote = s => `'${s.replaceAll("'", "'\\''")}'`
  const fakeScript = path.join(dir, "fake-hot-agy.mjs")
  const fakeAgy = path.join(dir, "fake-hot-agy")
  await fs.writeFile(fakeScript, [
    "import { execFileSync, spawnSync } from 'node:child_process'",
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "const { HOME, SPAWNS_FILE } = process.env",
    "const cli = path.join(HOME, '.gemini', 'antigravity-cli')",
    "const convIdx = process.argv.indexOf('--conversation')",
    "const id = convIdx >= 0 ? process.argv[convIdx + 1] : '00000000-0000-0000-0000-000000000001'",
    "const file = path.join(cli, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl')",
    "fs.appendFileSync(SPAWNS_FILE, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + '\\n')",
    "if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true)",
    "let buf = ''",
    "let attached = 0",
    "let turn = 0",
    "const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })",
    "process.stdin.setEncoding('utf8').on('data', chunk => {",
    "  buf += chunk",
    "  while (buf.startsWith('\\x16')) {",
    "    buf = buf.slice(1)",
    "    const mime = execFileSync('wl-paste', ['--list-types'], { encoding: 'utf8' }).trim()",
    "    execFileSync('wl-paste', ['--type', mime])",
    "    attached++",
    "    process.stdout.write(`▸ 📎 ${attached} media attached (ctrl+o to expand)\\r\\n`)",
    "  }",
    "  const end = buf.search(/\\x1b\\[201~[\\r\\n]/)",
    "  if (end < 0) return",
    "  const raw = buf.slice(0, end)",
    "  buf = buf.slice(end + 7)",
    "  if (!raw.startsWith('\\x1b[200~')) process.exit(123)",
    "  const prompt = raw.slice(6)",
    "  const media = attached",
    "  attached = 0",
    "  turn++",
    "  fs.mkdirSync(path.dirname(file), { recursive: true })",
    "  fs.appendFileSync(file, row('USER_INPUT', 'DONE', { source: 'USER_EXPLICIT', content: `<USER_REQUEST>\\n${prompt}\\n</USER_REQUEST>` }) + '\\n')",
    "  const hooksPath = path.join(process.cwd(), '.agents', 'hooks.json')",
    "  let injected = 0",
    "  if (fs.existsSync(hooksPath)) {",
    "    const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'))",
    "    const cmd = hooks['magpie-input']?.PreInvocation?.[0]?.command",
    "    if (cmd) {",
    "      const out = JSON.parse(spawnSync('sh', ['-c', cmd], { encoding: 'utf8' }).stdout || '{}')",
    "      for (const step of out.injectSteps ?? []) {",
    "        injected++",
    "        fs.appendFileSync(file, row('USER_INPUT', 'DONE', { source: 'SYSTEM_SDK', content: `<USER_REQUEST>\\n${step.userMessage}\\n</USER_REQUEST>` }) + '\\n')",
    "      }",
    "    }",
    "  }",
    "  fs.appendFileSync(file, row('PLANNER_RESPONSE', 'DONE', { source: 'MODEL', content: `pid:${process.pid}:turn:${turn}:media:${media}:injected:${injected}`, input_tokens: 3, output_tokens: 1, cache_read_tokens: 0 }) + '\\n')",
    "})",
    "setInterval(() => {}, 1000)",
    "process.stdout.write('\\x1b[?2004h\\x1b[90m? for shortcuts\\x1b[m\\r\\n')",
  ].join("\n") + "\n", { mode: 0o600 })
  await fs.writeFile(fakeAgy, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(fakeScript)} "$@"\n`, { mode: 0o700 })

  const env = { PATH: process.env.PATH, HOME: selected, SPAWNS_FILE: spawnsFile }
  const mcpA = { port: 45300, token: "linux-tok-a", tools: [{ name: "echo", inputSchema: { type: "object" } }] }
  const t1 = await realRunTui(fakeAgy, {
    prompt: "Cold with steps", inputSteps: ["chunk-1"], model: "chosen-model", env, mcp: mcpA, keep: true, hot: true, timeoutMs: 5000,
  })
  t.after(async () => {
    await t1.conversation.live?.close()
    await fs.rm(t1.conversation.directory, { recursive: true, force: true }).catch(() => {})
  })
  assert.equal(t1.conversation.inputs, 2)
  assert.match(t1.text, /^pid:\d+:turn:1:media:0:injected:1$/)
  const pid1 = t1.conversation.live.pid

  const t2 = await realRunTui(fakeAgy, {
    parts: [{ type: "text", text: "Hot with image" }, { type: "image", mimeType: "image/png", data: PNG_1X1 }],
    model: "chosen-model", env, mcp: mcpA, keep: true, hot: true, resume: t1.conversation, timeoutMs: 5000,
  })
  assert.equal(t2.conversation.live.pid, pid1)
  assert.equal(t2.conversation.inputs, 3)
  assert.equal(t2.text, `pid:${pid1}:turn:2:media:1:injected:0`)

  // Token change closes live PID and falls back to cold resume.
  const t3 = await realRunTui(fakeAgy, {
    prompt: "New token", model: "chosen-model", env, mcp: { ...mcpA, token: "linux-tok-b" },
    keep: true, hot: true, resume: t2.conversation, timeoutMs: 5000,
  })
  t.after(() => t3.conversation.live?.close())
  assert.notEqual(t3.conversation.live.pid, pid1)
  assert.equal(t2.conversation.live.alive, false)
  assert.throws(() => process.kill(pid1, 0), { code: "ESRCH" })
  assert.equal(t3.conversation.inputs, 4)

  await t3.conversation.live.close()
  assert.throws(() => process.kill(t3.conversation.live.pid, 0), { code: "ESRCH" })
  await assert.rejects(fs.stat(path.join(t3.conversation.directory, "launch")), { code: "ENOENT" })
  await fs.stat(path.join(t3.conversation.directory, "home"))
})
