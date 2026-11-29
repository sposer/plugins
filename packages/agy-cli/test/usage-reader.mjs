import assert from "node:assert/strict"
import path from "node:path"
import { test } from "node:test"
import { forgetStoredSignIn } from "../signin.mjs"
import { createUsageReader, parseUsageReport } from "../usage.mjs"
import { fixture } from "./usage-fixture.mjs"

const startupAuthLogs = [
  "W1115 15:13:30.249469      10 cache.go:157] error getting token source: You are not logged into Antigravity.",
  "I1115 15:13:30.317328       1 server_oauth.go:226] OAuth: authenticated successfully",
  "I1115 15:13:32.684688       1 printmode.go:411] Print mode: silent auth succeeded",
].join("\n")

test("only concurrent refreshes share work, and callers cannot mutate each other's data", async t => {
  const f = await fixture(t, { TEST_MODE: "delay" })
  const read = createUsageReader(() => f.executable, f.options)
  const results = await Promise.all([read(), read(), read()])
  assert.equal((await f.logs()).length, 2)
  assert.equal(results[0].signIn, "kept")
  results[0].windows[0].used = 99
  assert.equal(results[1].windows[0].used, 25)
  await read()
  assert.equal((await f.logs()).length, 4)
  await f.assertClean()
})

test("reports sanitized failures and preserves the bridge sign-in; failures back off, then are retried", async t => {
  for (const [message, expected, signIn] of [
    ["Not logged in secret@example.com https://secret.invalid/token", /sign in again/, "expired"],
    ["Eligibility check failed: EOF secret@example.com", /eligibility check failed on a network/, "kept"],
    ["not eligible secret@example.com", /not eligible/, "kept"],
    // Google's 403 #3501 (agy 1.5.9's words, three people on X on 11-16):
    // the account, with what to do about it, not "not eligible"
    ["Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. Please contact your administrator to request a license. If you are not an enterprise user and believe you are receiving this message as an error, please try using the latest version and logging in again. (#3501). Please log out (/logout) and log back in (/login). secret@example.com", /#3501[\s\S]*\/logout[\s\S]*AGY_ADC_AUTH/, "kept"],
    ["connection refused: secret@example.com https://secret.invalid", /network or proxy/, "kept"],
    ["unrecognized secret@example.com", /could not read usage/, "kept"],
  ]) {
    const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: message })
    let clock = 1_000_000
    const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock })
    const result = await read()
    assert.deepEqual(result.windows, [])
    assert.equal(result.signIn, signIn)
    assert.match(result.error, expected)
    assert.doesNotMatch(result.error, /secret|https:/)
    const runs = (await f.logs()).length
    f.env.TEST_MODE = ""
    // held: agy isn't run again until the backoff ends
    const again = await read()
    assert.deepEqual(again.windows, [])
    assert.equal(again.error, result.error)
    assert.equal((await f.logs()).length, runs)
    clock += 10 * 60 * 1000
    const ok = await read()
    assert.equal(ok.windows.length, 1)
    assert.equal(ok.signIn, signIn === "expired" ? "renewed" : "kept")
    await f.assertClean()
  }
})

test("startup auth diagnostics cannot invalidate a usable sign-in on command failure", async t => {
  for (const [stderr, finalError] of [
    [startupAuthLogs + "\nconnection reset by peer", undefined],
    [startupAuthLogs, "quota request timed out"],
    [startupAuthLogs, undefined],
  ]) {
    forgetStoredSignIn({ dead: true })
    t.after(() => forgetStoredSignIn({ dead: true }))
    const f = await fixture(t, {
      TEST_MODE: "fail", TEST_ERROR: stderr,
      ...(finalError ? { TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error: finalError }) } : {}),
    })
    const stored = { state: "present", fp: "healthy", canRenew: true, expired: false }
    let clock = 0
    const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored, now: () => clock })
    const result = await read()
    assert.equal(result.signIn, "kept")
    f.env.TEST_MODE = ""
    clock += 10 * 60 * 1000
    assert.equal((await read()).windows.length, 1, "same credential must recover without logging in")
  }
})

test("a final structured error takes precedence over contradictory diagnostics", async t => {
  for (const [stderr, error, signIn] of [
    ["Authentication required", "connection reset", "kept"],
    [startupAuthLogs + "\nconnection reset", "Authentication required", "expired"],
    [startupAuthLogs, "invalid_grant: Token has been expired or revoked", "expired"],
  ]) {
    const f = await fixture(t, {
      TEST_MODE: "fail", TEST_ERROR: stderr,
      TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error }),
    })
    assert.equal((await createUsageReader(() => f.executable, f.options)()).signIn, signIn)
  }
  assert.throws(() => parseUsageReport({ status: "ERROR", error: "connection reset", response: "Authentication required" }), e => e.kind !== "auth")
})

test("a timeout with only OAuth diagnostics backs off and recovers with the same sign-in", async t => {
  forgetStoredSignIn({ dead: true })
  t.after(() => forgetStoredSignIn({ dead: true }))
  const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: startupAuthLogs })
  const stored = { state: "present", fp: "refreshing", canRenew: true, expired: true }
  let clock = 0
  const read = createUsageReader(() => f.executable, { ...f.options, timeoutMs: 3000, now: () => clock, signIn: async () => stored })
  assert.equal((await read()).signIn, "kept")
  const runs = (await f.logs()).length
  assert.equal(runs, 2, "the report child must have started")
  assert.equal((await read()).signIn, "kept")
  assert.equal((await f.logs()).length, runs)
  f.env.TEST_MODE = ""
  clock += 10 * 60 * 1000
  assert.equal((await read()).windows.length, 1)
  await f.assertClean()
})

test("backoff doubles per failure up to six hours", async t => {
  const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: "unrecognized" })
  let clock = 0
  const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock })
  const minute = 60 * 1000
  const runs = async () => (await f.logs()).filter(l => l.args[0] !== "--version").length
  await read()
  for (const wait of [10, 20, 40, 80, 160, 320, 360, 360]) {
    const before = await runs()
    clock += (wait - 1) * minute
    await read()
    assert.equal(await runs(), before, `run again before ${wait} minutes`)
    clock += minute
    await read()
    assert.equal(await runs(), before + 1, `not run again after ${wait} minutes`)
  }
  await f.assertClean()
})

test("never runs agy while it has no stored sign-in, or one that ended with nothing to renew it", async t => {
  const f = await fixture(t)
  const ended = { state: "present", fp: "a", canRenew: false, expiresAt: 1, expired: true }
  for (const stored of [{ state: "missing" }, ended]) {
    let reads = 0
    const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => { reads++; return stored } })
    for (let i = 0; i < 3; i++) {
      const result = await read()
      assert.deepEqual(result.windows, [])
      assert.equal(result.signIn, "expired")
      assert.match(result.error, /sign in again|Sign in again/i)
    }
    assert.equal(reads, 3)
  }
  await assert.rejects(f.logs(), { code: "ENOENT" })
  // signing in again: agy runs, and the sign-in reads as renewed
  let stored = { state: "missing" }
  const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored })
  assert.equal((await read()).signIn, "expired")
  stored = { state: "present", fp: "b", canRenew: true, expiresAt: 0, expired: false }
  const back = await read()
  assert.equal(back.windows.length, 1)
  assert.equal(back.signIn, "renewed")
  assert.equal((await read()).signIn, "kept")
  await f.assertClean()
})

test("a sign-in agy failed on isn't run again in the background until another is stored", async t => {
  forgetStoredSignIn({ dead: true })
  t.after(() => forgetStoredSignIn({ dead: true }))
  const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: "You are not logged in. Please sign in." })
  let clock = 0
  let stored = { state: "present", fp: "old", canRenew: true, expiresAt: 0, expired: false }
  const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock, signIn: async () => stored })
  assert.equal((await read()).signIn, "expired")
  const runs = (await f.logs()).length
  f.env.TEST_MODE = ""
  clock += 7 * 60 * 60 * 1000
  const held = await read()
  assert.equal(held.signIn, "expired")
  assert.equal((await f.logs()).length, runs)
  stored = { ...stored, fp: "new", expired: false }
  const back = await read()
  assert.equal(back.windows.length, 1)
  assert.equal(back.signIn, "renewed")
  await f.assertClean()
})

test("a hung sign-in with an ended token is never restarted until the credential changes", async t => {
  for (const output of ["", "Open https://accounts.google.com/ to sign in", startupAuthLogs + "\nWaiting for browser authentication"]) {
    forgetStoredSignIn({ dead: true })
    t.after(() => forgetStoredSignIn({ dead: true }))
    const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: output })
    let stored = { state: "present", fp: "hung", canRenew: true, expired: true }
    let clock = 0
    const read = createUsageReader(() => f.executable, { ...f.options, timeoutMs: 3000, now: () => clock, signIn: async () => stored })
    assert.equal((await read()).signIn, "expired")
    const runs = (await f.logs()).length
    assert.equal(runs, 2, "the report child must have started")
    f.env.TEST_MODE = ""
    for (const hours of [0, 7, 24]) {
      clock = hours * 60 * 60 * 1000
      assert.equal((await read()).signIn, "expired")
      assert.equal((await f.logs()).length, runs, "background polling must not reopen the browser")
    }
    stored = { ...stored, fp: "signed-in-again", expired: false }
    const result = await read()
    assert.equal(result.signIn, "renewed")
    assert.equal(result.windows.length, 1)
    await f.assertClean()
  }
})

test("a timeout with a live access token preserves the sign-in", async t => {
  const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: "Waiting for browser authentication" })
  const live = { state: "present", fp: "live", canRenew: true, expiresAt: Date.now() + 3600_000, expired: false }
  const result = await createUsageReader(() => f.executable, { ...f.options, timeoutMs: 3000, signIn: async () => live })()
  assert.equal(result.signIn, "kept")
  await f.assertClean()
})

test("missing executables and filesystem failures do not leak local paths", async t => {
  const f = await fixture(t)
  for (const executable of [null, path.join(f.env.TEST_LOG, "missing")]) {
    const result = await createUsageReader(() => executable, f.options)()
    assert.equal(result.windows.length, 0)
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /agy-usage-test-/)
    await f.assertClean()
  }
  const result = await createUsageReader(() => f.executable, { ...f.options, tempRoot: f.executable })()
  assert.ok(result.error)
  assert.doesNotMatch(result.error, /agy-usage-test-/)
})
