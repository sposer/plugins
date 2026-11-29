import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { readFileSync } from "node:fs"
import fs from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import path from "node:path"
import { test } from "node:test"
import { fetchUsage } from "../usage.mjs"
import { fixture, timedOut, waitForNotRunning, waitForPidExit } from "./usage-fixture.mjs"

test("queries only the structured command in a private, restricted workspace and cleans up", async t => {
  const f = await fixture(t, { AGY_CLI_DISABLE_AUTO_UPDATE: "false", TEST_HOOK: "1" })
  const originalSpawn = childProcess.spawn
  const spawns = []
  let result
  try {
    childProcess.spawn = (file, args, options) => {
      spawns.push({ file, args, options })
      return originalSpawn(file, args, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  assert.equal(logs.length, 2)
  assert.equal(spawns.length, 2)
  for (const [index, actual] of spawns.entries()) {
    if (actual.file === "taskkill") continue
    if (process.platform !== "win32") {
      assert.equal(actual.file, f.executable)
      assert.deepEqual(actual.args, logs[index].args)
      assert.equal(actual.options.detached, true)
    } else {
      assert.equal(actual.options.detached, false)
    }
    assert.equal(actual.options.windowsHide, true, "usage must hide both version and report child windows")
    assert.deepEqual(actual.options.stdio, ["ignore", "pipe", "pipe"])
    assert.equal(path.basename(actual.options.cwd), path.basename(logs[index].cwd))
    assert.equal(actual.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, "false", "a value the user set is passed on as written")
    assert.equal(actual.options.env.TEST_LOG, f.env.TEST_LOG)
    assert.notEqual(actual.options.env, f.env)
  }
  assert.deepEqual(logs[0].args, ["--version"])
  // agy's default agent: a custom agent's session costs about four times the quota.
  assert.deepEqual(logs[1].args.slice(0, -1), ["-p", "/usage", "--output-format", "json", "--print-timeout"])
  assert.match(logs[1].args.at(-1), /^\d+s$/)
  assert.equal(logs[1].hook, "deny")
  for (const log of logs) {
    if (process.platform !== "win32") assert.equal(log.mode, 0o700)
    assert.equal(log.update, "false")
    assert.equal(log.guard, 1)
    // macOS process.cwd() canonicalizes /var to /private/var.
    assert.equal(path.basename(log.path.split(path.delimiter)[0]), path.basename(log.cwd))
    assert.equal(path.dirname(log.browser), log.path.split(path.delimiter)[0])
    assert.equal(path.basename(log.browser), process.platform === "win32" ? "open.cmd" : "open")
    await assert.rejects(fs.stat(log.cwd), { code: "ENOENT" })
  }
  assert.equal(f.env.AGY_CLI_DISABLE_AUTO_UPDATE, "false")
  await f.assertClean()
})

test("with nothing set, usage children run with auto-update off", async t => {
  const f = await fixture(t)
  const env = { ...f.env }
  for (const key of Object.keys(env)) if (/^agy_cli_disable_auto_update$/i.test(key)) delete env[key]
  const result = await fetchUsage(f.executable, { ...f.options, env })
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  assert.equal(logs.length, 2)
  for (const log of logs) assert.equal(log.update, "true")
  assert.equal("AGY_CLI_DISABLE_AUTO_UPDATE" in env, false)
})

test("simulated Windows fetches usage with hidden, attached children and a cmd browser guard", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, { PATH: "/usr/bin:/bin", Path: "C:\\Windows\\System32" })
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  const originalSpawn = childProcess.spawn
  const spawns = []
  let taskkills = 0
  let result
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" })
    childProcess.spawn = (file, args, options) => {
      if (file === "taskkill") {
        taskkills++
        return { unref() {} }
      }
      spawns.push({ file, args, options })
      return originalSpawn(file, args, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    Object.defineProperty(process, "platform", descriptor)
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  assert.equal(logs.length, 2)
  assert.equal(spawns.length, 2)
  assert.equal(taskkills, 0, "a clean Windows run must never launch taskkill")
  for (const [index, actual] of spawns.entries()) {
    assert.equal(actual.file, f.executable)
    assert.deepEqual(actual.args, logs[index].args)
    assert.equal(path.basename(actual.options.cwd), path.basename(logs[index].cwd))
    assert.equal(actual.options.detached, false, "Windows children stay attached to the runner")
    assert.equal(actual.options.windowsHide, true)
    assert.equal(actual.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true")
    assert.ok(!("Path" in actual.options.env), "mixed-case Path must be folded into PATH")
    assert.equal(actual.options.env.PATH, actual.options.cwd + path.delimiter + "/usr/bin:/bin")
  }
  for (const log of logs) {
    assert.equal(log.update, "true")
    assert.equal(path.basename(path.dirname(log.browser)), path.basename(log.cwd))
    assert.equal(path.basename(log.browser), "open.cmd")
    assert.equal(log.browserContent, "@exit /b 1\r\n")
    await assert.rejects(fs.stat(log.cwd), { code: "ENOENT" })
  }
  await f.assertClean()
})

test("simulated Windows timeouts kill the whole tree via taskkill /T /F /PID", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, { TEST_MODE: "hang" })
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  let run
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" })
    run = await timedOut(f, {
      // Emulate taskkill termination so the killed child releases its pipes on this POSIX host.
      onTaskkill(args) { try { process.kill(Number(args[3]), "SIGKILL") } catch {} },
    })
  } finally {
    Object.defineProperty(process, "platform", descriptor)
  }
  const treeKills = run.kills.filter(kill => kill.args[3] === String(run.target.pid))
  assert.equal(treeKills.length, 1)
  assert.deepEqual(treeKills[0].args, ["/T", "/F", "/PID", String(run.target.pid)])
  assert.equal(treeKills[0].options.windowsHide, true)
  // The runner must actually stop both children, not just stop waiting for them.
  for (const pid of await f.pids(run.children)) await waitForPidExit(pid)
  await f.assertClean()
})

test("simulated Windows tree-kills pipe-holding descendants after the CLI parent exits", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t, { TEST_MODE: "descendant" })
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  const originalSpawn = childProcess.spawn
  const kills = []
  let result
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" })
    childProcess.spawn = (file, args, options) => {
      if (file === "taskkill") {
        kills.push({ args, options })
        // Emulate /T tree termination so the inherited pipe closes on this POSIX host.
        try { process.kill(Number(readFileSync(f.env.TEST_DESCENDANT, "utf8")), "SIGKILL") } catch {}
        try { process.kill(Number(args[3]), "SIGKILL") } catch {}
        return { unref() {} }
      }
      return originalSpawn(file, args, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    Object.defineProperty(process, "platform", descriptor)
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  const treeKills = kills.filter(kill => kill.args[3] === String(logs[1].pid))
  assert.equal(treeKills.length, 1)
  assert.deepEqual(treeKills[0].args, ["/T", "/F", "/PID", String(logs[1].pid)])
  await waitForNotRunning(Number(await fs.readFile(f.env.TEST_DESCENDANT, "utf8")))
  await f.assertClean()
})

test("retries locked-directory removal (EBUSY) until it succeeds", async t => {
  const f = await fixture(t)
  const originalRm = fs.rm
  const attempts = []
  let result
  try {
    fs.rm = async (target, options) => {
      attempts.push(target)
      if (attempts.length <= 2) {
        const error = new Error("EBUSY: directory is locked")
        error.code = "EBUSY"
        throw error
      }
      return originalRm(target, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    fs.rm = originalRm
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  assert.equal(attempts.length, 3)
  for (const target of attempts) assert.ok(path.basename(target).startsWith("magpie-agy-usage-"))
  await f.assertClean()
})

test("stops retrying locked-directory removal after four attempts without failing the query", async t => {
  const f = await fixture(t)
  const originalRm = fs.rm
  let attempts = 0
  try {
    fs.rm = async () => {
      attempts++
      const error = new Error("EBUSY: directory is locked")
      error.code = "EBUSY"
      throw error
    }
    syncBuiltinESMExports()
    assert.equal((await fetchUsage(f.executable, f.options)).windows[0].used, 25)
  } finally {
    fs.rm = originalRm
    syncBuiltinESMExports()
  }
  assert.equal(attempts, 4)
  const root = path.dirname(f.env.TEST_LOG)
  for (const name of (await fs.readdir(root)).filter(name => name.startsWith("magpie-agy-usage-"))) {
    await fs.rm(path.join(root, name), { recursive: true, force: true })
  }
  await f.assertClean()
})

test("rejects old/unverified versions before any possible model prompt", async t => {
  for (const version of ["1.1.10", "0.9.0", "garbage", "1.3", "1.3.5-beta"]) {
    const f = await fixture(t, { TEST_VERSION: version })
    await assert.rejects(fetchUsage(f.executable, f.options), /1\.1\.11 or later/)
    assert.equal((await f.logs()).length, 1)
    await f.assertClean()
  }
  for (const version of ["1.1.11", "1.2.0", "2.0.0"]) {
    const f = await fixture(t, { TEST_VERSION: version })
    assert.equal((await fetchUsage(f.executable, f.options)).windows.length, 1)
    await f.assertClean()
  }
})

test("invalid and oversized stdout/stderr reports fail within the output budget", async t => {
  for (const [mode, expected, maxOutputBytes] of [
    ["malformed", /invalid usage report/, undefined],
    ["oversize", /size limit/, undefined],
    ["combined-output", /size limit/, 1000],
  ]) {
    const f = await fixture(t, { TEST_MODE: mode })
    await assert.rejects(fetchUsage(f.executable, { ...f.options, ...(maxOutputBytes ? { maxOutputBytes } : {}) }), expected)
    await f.assertClean()
  }
})

test("version/report hangs time out, terminate the process, and leave no workspace", async t => {
  for (const mode of ["version-hang", "hang"]) {
    const f = await fixture(t, { TEST_MODE: mode })
    const run = await timedOut(f, { version: mode === "version-hang" })
    // The runner must actually stop the child, not just stop waiting for it.
    for (const pid of await f.pids(run.children)) await waitForPidExit(pid)
    await f.assertClean()
  }
})

test("cancellation stops a running report and cleans its private workspace", async t => {
  const f = await fixture(t, { TEST_MODE: "hang" })
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 600)
  try {
    await assert.rejects(fetchUsage(f.executable, { ...f.options, signal: controller.signal }), /cancelled/)
  } finally { clearTimeout(timer) }
  await f.assertClean()
  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  await assert.rejects(fetchUsage(f.executable, { ...f.options, signal: alreadyAborted.signal }), /cancelled/)
  await f.assertClean()
})

test("terminates owned pipe-inheriting descendants even when the CLI parent already exited", async t => {
  const f = await fixture(t, { TEST_MODE: "descendant" })
  await fetchUsage(f.executable, f.options)
  const pid = Number(await fs.readFile(f.env.TEST_DESCENDANT, "utf8"))
  if (process.platform === "win32") {
    await waitForPidExit(pid)
  } else {
    await waitForNotRunning(pid)
  }
  await f.assertClean()
})
