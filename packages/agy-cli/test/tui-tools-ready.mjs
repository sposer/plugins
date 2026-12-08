// Verifies the cold-launch MCP tools/list readiness gate: waiting for control
// list flush + settle before pasting, skipping extra settle when tools/list
// finishes early, failing 502 tools_not_loaded on timeout (including late flush
// and cold resume without auto-replay) or PTY exit, and caching fitTools.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import fsSync from "node:fs"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import test from "node:test"
import vm from "node:vm"
import { transcriptFile } from "../tui-transcript.mjs"
import { createBridgeKit, tick } from "./testkit.mjs"

const require = createRequire(import.meta.url)
const INDEX_URL = new URL("../index.mjs", import.meta.url)
const RUNTIME = "agy-tools-ready:runtime"
const PRELUDE = `import { process, performance } from "${RUNTIME}";\n`
const MCP_TOKEN_ENV = "AGY_BRIDGE_TOKEN"

const SAMPLE_TOOLS = [
  {
    name: "read_file",
    description: "Read a file from disk.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string", description: "File path to read." } },
      required: ["path"],
    },
  },
]

function baseBody(overrides = {}) {
  return {
    model: "gemini-4-argon-high",
    max_tokens: 128,
    stream: false,
    tools: SAMPLE_TOOLS,
    messages: [{ role: "user", content: "Hello" }],
    ...overrides,
  }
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

class FakeModelsCommand extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  constructor() {
    super()
    setImmediate(() => {
      this.stdout.emit("data", "gemini-4-argon-high  Gemini 4 Argon (High)\n")
      this.emit("close", 0, null)
    })
  }
  kill() { return true }
}

async function createToolsReadyStack(t, { env: extraEnv = {}, onSpawn } = {}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "agy-tools-ready-"))
  const home = path.join(tmp, "home")
  const agyDir = path.join(tmp, "bin")
  await fs.mkdir(home, { recursive: true })
  await fs.mkdir(agyDir, { recursive: true })
  const agyPath = path.join(agyDir, "agy")
  await fs.writeFile(agyPath, "", { mode: 0o755 })

  const env = {
    PATH: agyDir,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(tmp, "localappdata"),
    XDG_STATE_HOME: path.join(tmp, "state"),
    AGY_PATH: agyPath,
    AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_EVENTS: "0",
    ...extraEnv,
  }

  let nextPid = 71000
  const liveProcs = new Map()
  const spawns = []
  const exitListeners = []
  let controlHandler = null
  let clockOffset = 0
  let frozenAt = null
  let delayHook = null
  const fakePerf = {
    timeOrigin: performance.timeOrigin,
    now: () => (frozenAt !== null ? frozenAt : performance.now() + clockOffset),
  }
  const scheduledSleeps = []
  const realTimersPromises = require("node:timers/promises")
  const trackedDelay = (ms, value, options) => {
    scheduledSleeps.push({ ms, at: fakePerf.now() })
    if (delayHook) {
      const custom = delayHook(ms, value, options)
      if (custom) return custom
    }
    return realTimersPromises.setTimeout(ms, value, options)
  }

  function startControlList(token, { deferFlush = false } = {}) {
    if (!controlHandler) throw new Error("control server not initialized")
    const socket = new EventEmitter()
    let data = ""
    let flushFn = null
    let flushedAt = null
    let resolveEnd
    const ended = new Promise(resolve => { resolveEnd = resolve })
    let resolveDone
    const done = new Promise(resolve => { resolveDone = resolve })

    const invokeFlush = () => {
      if (!flushFn) return false
      const fn = flushFn
      flushFn = null
      flushedAt = fakePerf.now()
      fn()
      setImmediate(() => {
        socket.emit("close")
        resolveDone({ response: JSON.parse(data.trim()), flushedAt })
      })
      return true
    }

    socket.writable = true
    socket.setEncoding = () => socket
    socket.end = (chunk, callback) => {
      if (!socket.writable) return
      socket.writable = false
      if (chunk) data += String(chunk)
      flushFn = typeof callback === "function" ? callback : () => {}
      resolveEnd()
      if (!deferFlush) invokeFlush()
    }
    socket.destroy = () => {
      if (!socket.writable) return
      socket.writable = false
      socket.emit("close")
    }
    controlHandler(socket)
    socket.emit("data", JSON.stringify({ token, kind: "list" }) + "\n")
    return {
      ended,
      done,
      flush: () => {
        invokeFlush()
        return { flushedAt }
      },
      flushedAt: () => flushedAt,
    }
  }

  class FakeScriptChild extends EventEmitter {
    stdout = new PassThrough()
    stderr = new PassThrough()
    closed = false
    inPaste = false
    pasteBuf = ""
    pasted = []
    pastedAt = []
    transcriptFile = null
    readyEmittedAt = null

    constructor(pid, agyPid, pidFile, argv, childEnv) {
      super()
      this.pid = pid
      this.agyPid = agyPid
      this.pidFile = pidFile
      this.argv = argv
      this.env = childEnv
      this.resumedId = argv.includes("--conversation") ? argv[argv.indexOf("--conversation") + 1] : null
      this.transcriptId = this.resumedId ?? `00000000-0000-4000-8000-${String(pid).padStart(12, "0")}`
      liveProcs.set(pid, this)
      liveProcs.set(agyPid, this)
      if (this.pidFile) fsSync.writeFileSync(this.pidFile, `${this.agyPid}\n`)
      const brainDir = path.join(this.env.HOME, ".gemini", "antigravity-cli", "brain")
      this.transcriptFile = transcriptFile(brainDir, this.transcriptId)

      this.stdin = new PassThrough()
      this.stdin.setEncoding("utf8").on("data", chunk => {
        if (this.closed) return
        this.handleInput(chunk)
      })

      setImmediate(() => {
        if (!this.closed) onSpawn?.(this)
      })
    }

    async readMcpToken() {
      const cfgPath = path.join(this.env.HOME, ".gemini", "config", "mcp_config.json")
      const cfg = JSON.parse(await fs.readFile(cfgPath, "utf8"))
      return cfg.mcpServers?.bridge?.env?.[MCP_TOKEN_ENV] ?? null
    }

    async beginListTools({ deferFlush = false } = {}) {
      const token = await this.readMcpToken()
      assert.ok(token, "mcp_config.json must contain bridge token")
      return startControlList(token, { deferFlush })
    }

    async listTools() {
      const handle = await this.beginListTools({ deferFlush: false })
      return await handle.done
    }

    emitReady() {
      if (this.closed) return
      this.readyEmittedAt = fakePerf.now()
      this.stdout.write("\x1b[?2004h\x1b[90m? for shortcuts\x1b[m\r\n")
    }

    handleInput(text) {
      let s = text
      while (s.length) {
        if (!this.inPaste) {
          const start = s.indexOf("\x1b[200~")
          if (start === -1) break
          this.inPaste = true
          this.pasteBuf = ""
          s = s.slice(start + 6)
        } else {
          const end = s.indexOf("\x1b[201~")
          if (end === -1) {
            this.pasteBuf += s
            break
          }
          this.pasteBuf += s.slice(0, end)
          this.inPaste = false
          const pasted = this.pasteBuf
          this.pasteBuf = ""
          this.pasted.push(pasted)
          this.pastedAt.push(fakePerf.now())
          this.completeTurn(pasted)
          s = s.slice(end + 6)
        }
      }
    }

    completeTurn(pasted) {
      if (this.closed) return
      fsSync.mkdirSync(path.dirname(this.transcriptFile), { recursive: true })
      const rows = [
        { type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${pasted}\n</USER_REQUEST>` },
        { type: "PLANNER_RESPONSE", status: "DONE", source: "MODEL", content: `ok:${this.pasted.length}`, input_tokens: 4, output_tokens: 1, cache_read_tokens: 0 },
      ]
      fsSync.appendFileSync(this.transcriptFile, rows.map(r => JSON.stringify(r)).join("\n") + "\n")
    }

    exitNow(code = 0, signal = null) {
      if (this.closed) return
      this.closed = true
      this.stdin.end()
      liveProcs.delete(this.pid)
      liveProcs.delete(this.agyPid)
      this.emit("exit", code, signal)
      this.emit("close", code, signal)
    }

    kill(signal = "SIGTERM") {
      this.exitNow(null, signal)
      return true
    }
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
          const proc = liveProcs.get(pid < 0 ? -pid : pid)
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

  const overrides = {
    "node:child_process": {
      spawn(file, args = [], opts = {}) {
        if (file === "/usr/bin/script") {
          const { pidFile, argv } = parseScript(args[args.indexOf("-c") + 1])
          const proc = new FakeScriptChild(nextPid++, nextPid++, pidFile, argv, opts.env ?? {})
          spawns.push(proc)
          return proc
        }
        return new FakeModelsCommand()
      },
      execFile(_file, _args, opts, cb) {
        if (typeof opts === "function") cb = opts
        setImmediate(() => cb(Object.assign(new Error("not found"), { code: 44 }), "", ""))
      },
    },
    "node:timers/promises": {
      setTimeout: trackedDelay,
    },
    "node:os": { homedir: () => home, tmpdir: () => tmp },
    "node:net": {
      createServer(handler) {
        controlHandler = handler
        return {
          once() { return this },
          listen(_port, _host, ready) { setImmediate(ready); return this },
          unref() { return this },
          close() {},
          address: () => ({ address: "127.0.0.1", port: 45999 }),
        }
      },
    },
  }

  const cache = new Map([
    [RUNTIME, synthetic({ process: fakeProcess, performance: fakePerf }, RUNTIME)],
  ])
  function moduleAt(key) {
    if (cache.has(key)) return cache.get(key)
    let mod
    if (key.startsWith("file:")) {
      const text = awaitReadSync(new URL(key))
      mod = new vm.SourceTextModule(PRELUDE + text, {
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

  function awaitReadSync(url) { return fsSync.readFileSync(url, "utf8") }

  const entry = moduleAt(INDEX_URL.href)
  await entry.link((specifier, referencing) => moduleAt(specifier.startsWith(".") ? new URL(specifier, referencing.identifier).href : specifier))
  await entry.evaluate()

  const plugin = await entry.namespace.AntigravityBridgePlugin({})
  const loaded = await plugin.auth.loader()

  t.after(async () => {
    for (const proc of [...liveProcs.values()]) proc.exitNow(0, null)
    await fs.rm(tmp, { recursive: true, force: true })
  })

  return {
    spawns,
    scheduledSleeps,
    freezeClock() {
      if (frozenAt === null) frozenAt = Math.ceil(fakePerf.now())
    },
    unfreezeClock() {
      if (frozenAt !== null) {
        clockOffset = frozenAt - performance.now()
        frozenAt = null
      }
    },
    advanceClock(ms) {
      if (frozenAt !== null) frozenAt += ms
      else clockOffset += ms
    },
    setDelayHook(fn) { delayHook = fn },
    now: () => fakePerf.now(),
    post(body) {
      return loaded.fetch("agy://local/v1/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    },
  }
}

function controllableTick(options) {
  return new Promise((resolve, reject) => {
    const signal = options?.signal
    if (signal?.aborted) {
      reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
      return
    }
    const onAbort = () => {
      clearImmediate(timer)
      reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" }))
    }
    const timer = setImmediate(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    })
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

test("cold launch waits for control socket flush plus 200ms settle before pasting, and skips extra settle when tools/list finishes early", async t => {
  let listFlushedAt = null
  let mode = "deferred"
  let pastedBeforeFlush = null
  let sleepsAfterReadyEarly = null
  const settleSleeps = []
  const stack = await createToolsReadyStack(t, {
    onSpawn(proc) {
      if (mode === "deferred") {
        // PTY becomes ready immediately. Send tools/list request at 20ms, hold
        // socket flush for 240ms (>200ms settle) to prove settling starts at
        // socket flush, not when the list request arrives. Then freeze the
        // virtual clock at flush and step +199ms -> +1ms to enforce the exact
        // 200ms settle boundary.
        setImmediate(() => proc.emitReady())
        setTimeout(() => {
          void proc.beginListTools({ deferFlush: true }).then(async handle => {
            await handle.ended
            await new Promise(r => setTimeout(r, 240))
            stack.freezeClock()
            pastedBeforeFlush = proc.pastedAt.length
            listFlushedAt = handle.flush().flushedAt
            stack.setDelayHook((ms, _value, options) => {
              settleSleeps.push({ ms, elapsed: stack.now() - listFlushedAt, pasted: proc.pasted.length })
              if (settleSleeps.length === 1) {
                stack.advanceClock(199)
                return controllableTick(options)
              }
              stack.advanceClock(1)
              stack.setDelayHook(null)
              stack.unfreezeClock()
              return controllableTick(options)
            })
          })
        }, 20)
      } else {
        // MCP tools/list flushes before PTY becomes ready; advance virtual clock
        // past the 200ms settle window before emitting ready and assert no
        // settle timer is scheduled after ready.
        setImmediate(() => {
          void proc.listTools().then(({ flushedAt }) => {
            listFlushedAt = flushedAt
            stack.advanceClock(350)
            const beforeReadySleeps = stack.scheduledSleeps.length
            proc.emitReady()
            sleepsAfterReadyEarly = () => stack.scheduledSleeps.slice(beforeReadySleeps)
          })
        })
      }
    },
  })

  const resDeferred = await stack.post(baseBody({ messages: [{ role: "user", content: "Deferred flush" }] }))
  assert.equal(resDeferred.status, 200)
  assert.equal(pastedBeforeFlush, 0, "prompt must not be pasted before control socket flush completes")
  assert.ok(listFlushedAt !== null)
  assert.deepEqual(settleSleeps, [
    { ms: 200, elapsed: 0, pasted: 0 },
    { ms: 1, elapsed: 199, pasted: 0 },
  ], "prompt must wait for the full 200ms settle window after flush without pasting at 199ms")
  const elapsedAfterFlush = stack.spawns[0].pastedAt[0] - listFlushedAt
  assert.ok(elapsedAfterFlush >= 200, `prompt must wait for full 200ms settle after flush (elapsed=${elapsedAfterFlush.toFixed(1)}ms)`)

  mode = "early"
  listFlushedAt = null
  const resEarly = await stack.post(baseBody({ messages: [{ role: "user", content: "Early list" }] }))
  assert.equal(resEarly.status, 200)
  assert.ok(listFlushedAt !== null)
  // After ready on the early-list path, settle is already satisfied (350ms > 200ms),
  // so no ~200ms settle sleep is scheduled between ready and paste.
  const postReadySleeps = sleepsAfterReadyEarly().filter(s => s.at <= stack.spawns[1].pastedAt[0])
  assert.equal(postReadySleeps.filter(s => s.ms >= 100 && s.ms <= 250).length, 0,
    `early tools/list must not schedule a second settle wait (sleeps=${JSON.stringify(postReadySleeps)})`)
})

test("cold launch fails 502 tools_not_loaded on timeout, late flush past deadline, or cold resume without auto-replay, and surfaces PTY exit immediately", async t => {
  let mode = "hang"
  let stack
  stack = await createToolsReadyStack(t, {
    env: { AGY_BRIDGE_TOOL_LIST_WAIT_MS: "220" },
    onSpawn(proc) {
      if (mode === "hang") {
        // PTY becomes ready but agy never queries MCP tools/list.
        setImmediate(() => proc.emitReady())
      } else if (mode === "late_flush") {
        // Wait past pause(35) so runTui has entered the tools wait loop and
        // armed listDeadline (+220ms), then jump the virtual clock past the
        // deadline while sleep(75) is in flight and invoke socket flush.
        setImmediate(() => proc.emitReady())
        setTimeout(() => {
          void proc.beginListTools({ deferFlush: true }).then(async handle => {
            await handle.ended
            stack.advanceClock(300)
            handle.flush()
          })
        }, 60)
      } else if (mode === "exit") {
        // PTY becomes ready and dies 40ms later while waiting for tools/list.
        setImmediate(() => proc.emitReady())
        setTimeout(() => proc.exitNow(1, null), 40)
      } else if (mode === "seed") {
        setImmediate(() => {
          void proc.listTools().then(() => {
            stack.advanceClock(250)
            proc.emitReady()
          })
        })
      }
    },
  })

  const resHang = await stack.post(baseBody({ messages: [{ role: "user", content: "No list" }] }))
  assert.equal(resHang.status, 502)
  const bodyHang = await resHang.json()
  assert.equal(bodyHang.error?.code, "tools_not_loaded")
  assert.equal(stack.spawns[0].pasted.length, 0, "timed-out cold launch must never paste a toolless prompt")

  mode = "late_flush"
  const resLateFlush = await stack.post(baseBody({ messages: [{ role: "user", content: "Late flush" }] }))
  assert.equal(resLateFlush.status, 502)
  const bodyLateFlush = await resLateFlush.json()
  assert.equal(bodyLateFlush.error?.code, "tools_not_loaded")
  assert.equal(stack.spawns[1].pasted.length, 0, "tools/list flush recorded after wait deadline must not unlock paste")

  mode = "exit"
  const resExit = await stack.post(baseBody({ messages: [{ role: "user", content: "Exit early" }] }))
  assert.equal(resExit.status, 502)
  const bodyExit = await resExit.json()
  assert.notEqual(bodyExit.error?.code, "tools_not_loaded")
  assert.equal(stack.spawns[2].pasted.length, 0)

  // Seed a kept conversation, then force a cold --conversation resume (changed tool
  // description invalidates hot reuse) whose tools/list times out: must return
  // 502 tools_not_loaded immediately without auto-replaying a second process.
  mode = "seed"
  const resSeed = await stack.post(baseBody({ messages: [{ role: "user", content: "Seed turn" }] }))
  assert.equal(resSeed.status, 200)
  const seedJson = await resSeed.json()
  const seedReply = seedJson.content[0].text
  const spawnsBeforeResume = stack.spawns.length

  mode = "hang"
  const changedTools = [{ ...SAMPLE_TOOLS[0], description: "Read a file from disk (updated)." }]
  const resResumeHang = await stack.post(baseBody({
    tools: changedTools,
    messages: [
      { role: "user", content: "Seed turn" },
      { role: "assistant", content: seedReply },
      { role: "user", content: "Follow up on cold resume" },
    ],
  }))
  assert.equal(resResumeHang.status, 502)
  const bodyResumeHang = await resResumeHang.json()
  assert.equal(bodyResumeHang.error?.code, "tools_not_loaded")
  assert.equal(stack.spawns.length, spawnsBeforeResume + 1, "cold-resume tools_not_loaded must not auto-replay a second process")
  assert.equal(stack.spawns.at(-1).pasted.length, 0)
})

test("TuiTurn caches fitted tool list, marks toolsListedAt on control list flush, and omits tool-list observer hooks when no tools exist", async t => {
  const seen = []
  let kit
  kit = await createBridgeKit({
    async runTui(_file, args) {
      const { observer, mcp } = args
      let listWaitWoken = false
      const hadHooks = Boolean(observer.toolsListedAt && observer.watchToolsListed && observer.prepareTools)
      let firstList = null
      let secondList = null
      let listedBefore = observer.toolsListedAt?.() ?? null
      let listedAfter = null
      if (hadHooks) {
        observer.prepareTools()
        observer.watchToolsListed(() => { listWaitWoken = true })
        firstList = await kit.control({ token: mcp.token, kind: "list" })
        listedAfter = observer.toolsListedAt()
        secondList = await kit.control({ token: mcp.token, kind: "list" })
        observer.watchToolsListed(null)
      }
      seen.push({ hadHooks, listWaitWoken, listedBefore, listedAfter, firstList, secondList })
      await tick()
      return {
        text: "done",
        thinking: "",
        usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        steps: 1,
        conversation: null,
      }
    },
  })
  t.after(() => kit.dispose())

  const withTools = await kit.request({ ...baseBody(), stream: false })
  assert.equal(withTools.status, 200)
  assert.equal(seen[0].hadHooks, true)
  assert.equal(seen[0].listedBefore, null)
  assert.ok(typeof seen[0].listedAfter === "number")
  assert.equal(seen[0].listWaitWoken, true)
  assert.deepEqual(seen[0].firstList, seen[0].secondList)
  assert.equal(seen[0].firstList.result.tools.length, 1)

  const noTools = await kit.request({ ...baseBody({ tools: [] }), stream: false })
  assert.equal(noTools.status, 200)
  assert.equal(seen[1].hadHooks, false)
})
