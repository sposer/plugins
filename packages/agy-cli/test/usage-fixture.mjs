import assert from "node:assert/strict"
import childProcess, { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import os from "node:os"
import path from "node:path"
import { fetchUsage } from "../usage.mjs"

export const report = groups => ({ status: "SUCCESS", command: { name: "usage", data: { groups } } })
export const group = (buckets, name = "Gemini Models", description = "For paid Pro plans, Argon quota is separate.") => ({ name, description, buckets })
export const bucket = (overrides = {}) => ({ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.75, ...overrides })

// Polls until the pid is gone. The bound is generous: a SIGKILLed child is
// reaped only when the kernel and this event loop get to it, which takes
// longer on a loaded machine.
export async function waitForPidExit(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (err) {
      if (err?.code === "ESRCH") return
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
}

// Polls until a descendant that was killed no longer runs code. A dead orphan
// can stay a zombie on Linux until its new parent reaps it.
export async function waitForNotRunning(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let state
  while (Date.now() < deadline) {
    if (process.platform === "linux") {
      // Minimal Linux images may not ship ps. Read the kernel's state directly.
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
        state = stat[stat.lastIndexOf(")") + 2]
      } catch (error) {
        if (error?.code === "ENOENT") return
        throw error
      }
    } else {
      state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()
    }
    if (!state || /^[ZX]/.test(state)) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail(`descendant ${pid} still runs (${state})`)
}

// Runs fetchUsage against a hanging fixture and returns the children it
// spawned. The timeout covers both children, and a loaded machine can spend
// all of it starting the version child, so the budget doubles until the
// timeout lands while the child under test runs (the report child, or with
// version: true the version child). With onTaskkill, taskkill calls are
// recorded and handed to it instead of being run.
export async function timedOut(f, { version = false, onTaskkill } = {}) {
  const originalSpawn = childProcess.spawn
  for (let timeoutMs = 600; ; timeoutMs *= 2) {
    const children = []
    const kills = []
    try {
      childProcess.spawn = (file, args, options) => {
        if (file === "taskkill" && onTaskkill) {
          kills.push({ args, options })
          onTaskkill(args)
          return { unref() {} }
        }
        const child = originalSpawn(file, args, options)
        children.push({ pid: child.pid })
        return child
      }
      syncBuiltinESMExports()
      await assert.rejects(fetchUsage(f.executable, { ...f.options, timeoutMs }), /timed out/)
    } finally {
      childProcess.spawn = originalSpawn
      syncBuiltinESMExports()
    }
    // The version child is spawned first, the report child second.
    const target = children[version ? 0 : 1]
    if (target || timeoutMs >= 20_000) {
      assert.ok(target, `the ${version ? "version" : "report"} child never started within ${timeoutMs}ms`)
      return { children, kills, target }
    }
    for (const pid of await f.pids(children)) await waitForPidExit(pid)
  }
}

export async function fixture(t, extraEnv = {}) {
  const isWin = process.platform === "win32"
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agy-usage-test-"))
  t.after(async () => {
    for (let i = 0; i < 6; i++) {
      try { await fs.rm(directory, { recursive: true, force: true }); break }
      catch { await new Promise(r => setTimeout(r, 50)) }
    }
  })
  const script = path.join(directory, "fake.mjs")
  const executable = path.join(directory, isWin ? "agy.cmd" : "agy")
  const logPath = path.join(directory, "calls.jsonl")
  await fs.writeFile(script, String.raw`
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
const args = process.argv.slice(2)
// A slow start on a loaded machine; set TEST_START_DELAY_MS to reproduce one.
const startDelay = Number(process.env.TEST_START_DELAY_MS) || 0
if (startDelay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startDelay)
const version = args[0] === "--version"
const guardRun = process.platform === "win32"
  ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "\"" + process.env.BROWSER + "\""], { windowsHide: true })
  : spawnSync(process.env.BROWSER)
const record = {
  args, cwd: process.cwd(), pid: process.pid,
  update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  path: process.env.PATH, browser: process.env.BROWSER,
  browserContent: (() => { try { return fs.readFileSync(process.env.BROWSER, "utf8") } catch { return null } })(),
  // The decision of the session's PreToolUse hook on a call of agy's own tool, run as agy runs it.
  hook: process.env.TEST_HOOK && !version ? (() => {
    const hooks = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".agents/hooks.json"), "utf8"))
    const { command } = hooks["magpie-tool-gate"].PreToolUse[0].hooks[0]
    const input = JSON.stringify({ hookEventName: "PreToolUse", toolCall: { name: "run_command", args: {} } })
    const ran = process.platform === "win32"
      ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "\"" + command + "\""], { input, encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true })
      : spawnSync("sh", ["-c", command], { input, encoding: "utf8" })
    try { return JSON.parse(ran.stdout).decision } catch { return null }
  })() : null,
  mode: fs.statSync(process.cwd()).mode & 0o777,
  guard: guardRun.status,
}
fs.appendFileSync(process.env.TEST_LOG, JSON.stringify(record) + "\n")
const mode = process.env.TEST_MODE
if (mode === "version-hang" && version || mode === "hang" && !version) {
  if (process.env.TEST_ERROR) console.error(process.env.TEST_ERROR)
  setInterval(() => {}, 1000)
}
else if (version) {
  console.log(process.env.TEST_VERSION || "1.3.5")
} else if (mode === "fail") {
  console.error(process.env.TEST_ERROR || "oops secret@example.com https://secret.invalid/token")
  if (process.env.TEST_FAILURE_REPORT) console.log(process.env.TEST_FAILURE_REPORT)
  process.exitCode = 1
} else if (mode === "oversize") {
  process.stdout.write("x".repeat(1024 * 1024 + 1))
} else if (mode === "combined-output") {
  process.stdout.write("x".repeat(600))
  process.stderr.write("y".repeat(600))
} else if (mode === "malformed") {
  console.log("invalid secret@example.com")
} else if (mode === "descendant") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit", windowsHide: true })
  fs.writeFileSync(process.env.TEST_DESCENDANT, String(child.pid))
  child.unref()
  console.log(process.env.TEST_REPORT)
} else {
  if (mode === "delay") await new Promise(resolve => setTimeout(resolve, 150))
  console.log(process.env.TEST_REPORT)
}
`)
  if (isWin) {
    await fs.writeFile(executable, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
  } else {
    await fs.writeFile(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o700 })
  }
  const env = { ...process.env, TEST_LOG: logPath, TEST_REPORT: JSON.stringify(report([group([bucket()])])), TEST_DESCENDANT: path.join(directory, "descendant"), ...extraEnv }
  return {
    executable, env,
    // agy's stored sign-in can't be read here (signin.mjs is tested on its own)
    options: { env, tempRoot: directory, signIn: async () => ({ state: "unknown" }) },
    async logs() { return (await fs.readFile(logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line)) },
    // Every pid to see gone after a kill: the spawned children, and the agy
    // each one ran that got as far as logging (on Windows a grandchild under
    // cmd.exe).
    async pids(children) {
      let logs = []
      try { logs = await this.logs() } catch (error) { if (error?.code !== "ENOENT") throw error }
      return [...new Set([...children.map(child => child.pid), ...logs.map(log => log.pid)])]
    },
    async assertClean() { assert.deepEqual((await fs.readdir(directory)).filter(name => name.startsWith("magpie-agy-usage-")), []) },
  }
}
