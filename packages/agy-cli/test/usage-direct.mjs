import assert from "node:assert/strict"
import http from "node:http"
import { test } from "node:test"
import { forgetStoredSignIn } from "../signin.mjs"
import { createUsageReader, quotaUserAgent, readQuotaDirect } from "../usage.mjs"
import { fixture } from "./usage-fixture.mjs"

// ---- an account agy refuses for its region (01dadada on X) -----------------
//
// agy 1.5.9's own answer when loadCodeAssist names an ineligible tier
// (UNSUPPORTED_LOCATION) and no current one, captured 2026-11-16 through
// CLOUD_CODE_URL; its own retrieveUserQuotaSummary had answered 200.
const REFUSED = JSON.stringify({
  conversation_id: "", status: "ERROR", response: "",
  error: "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.",
  duration_seconds: 0, num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, thinking_tokens: 0 },
  finished_reason: "error",
})
// Its loadCodeAssist and retrieveUserQuotaSummary replies (trimmed).
const LOAD = {
  allowedTiers: [{ id: "free-tier", name: "Antigravity", isDefault: true }],
  ineligibleTiers: [{ reasonCode: "UNSUPPORTED_LOCATION", reasonMessage: "Your current account is not eligible for Antigravity, because it is not currently available in your location." }],
  cloudaicompanionProject: "aicode-consumers",
}
const SUMMARY = {
  groups: [{
    displayName: "Gemini Models",
    description: "Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash",
    buckets: [
      { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: "2026-11-22T11:19:33Z", remainingFraction: 0.75 },
      { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", resetTime: "2026-11-16T16:19:33Z", remainingFraction: 0.5 },
    ],
  }],
}
const STORED = { token: { access_token: "ya29.live", refresh_token: "1//refresh", expiry: "0001-01-01T00:00:00Z", token_type: "Bearer" }, auth_method: "consumer", id_token_email: "secret@example.com" }

async function codeAssist(t, answer = {}) {
  const calls = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(body || "null") })
      const name = req.url.replace(/^\/v1internal:/, "")
      const [status, reply] = answer[name] ?? [200, name === "loadCodeAssist" ? LOAD : SUMMARY]
      res.writeHead(status, { "Content-Type": "application/json" })
      res.end(JSON.stringify(reply))
    })
  })
  await new Promise(r => server.listen(0, "127.0.0.1", r))
  t.after(() => new Promise(r => server.close(r)))
  return { url: `http://127.0.0.1:${server.address().port}`, calls }
}

test("an account agy refuses for its region has its quota read the way agy reads it", async t => {
  const api = await codeAssist(t)
  const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: "", TEST_FAILURE_REPORT: REFUSED, TEST_VERSION: "1.5.9", CLOUD_CODE_URL: api.url })
  const quota = o => readQuotaDirect({ ...o, stored: async () => STORED })
  const result = await createUsageReader(() => f.executable, { ...f.options, quota })()
  assert.equal(result.error, undefined)
  assert.equal(result.signIn, "kept")
  assert.deepEqual(result.windows.map(w => [w.name, w.used, w.resetsAt]), [
    ["Gemini · 7 days", 25, "2026-11-22T11:19:33.000Z"],
    ["Gemini · 5 hours", 50, "2026-11-16T16:19:33.000Z"],
  ])
  // the two requests agy makes, as it makes them
  assert.deepEqual(api.calls.map(c => [c.method, c.url, c.body]), [
    ["POST", "/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }],
    ["POST", "/v1internal:retrieveUserQuotaSummary", { project: "aicode-consumers" }],
  ])
  for (const c of api.calls) {
    assert.equal(c.headers.authorization, "Bearer ya29.live")
    assert.equal(c.headers["content-type"], "application/json")
    assert.equal(c.headers["user-agent"], quotaUserAgent("1.5.9", "consumer"))
  }
  await f.assertClean()
})

test("the direct read's User-Agent is agy's", () => {
  assert.equal(quotaUserAgent("1.5.10", "consumer", "win32", "x64"),
    "antigravity/cli/1.5.10 (aidev_client; os_type=windows; arch=amd64; cl=1023297289; auth_method=consumer)")
  assert.equal(quotaUserAgent("1.5.9", "consumer", "darwin", "arm64"),
    "antigravity/cli/1.5.9 (aidev_client; os_type=darwin; arch=arm64; cl=1021519450; auth_method=consumer)")
  assert.match(quotaUserAgent("1.6.0", "", "win32", "x64"), /^antigravity\/cli\/1\.6\.0 \(aidev_client; os_type=windows; arch=amd64; cl=\d+; auth_method=consumer\)$/)
})

test("an access token about to end is renewed in memory for the direct read, never stored", async t => {
  const api = await codeAssist(t)
  const renewals = []
  const fetchFn = async (url, init) => {
    if (String(url).startsWith("https://oauth2.googleapis.com/token")) {
      renewals.push(Object.fromEntries(new URLSearchParams(init.body)))
      return new Response(JSON.stringify({ access_token: "ya29.fresh", expires_in: 3599 }), { status: 200 })
    }
    return fetch(url, init)
  }
  const ending = structuredClone(STORED)
  ending.token.expiry = new Date(Date.now() + 30_000).toISOString()
  const data = await readQuotaDirect({ env: { CLOUD_CODE_URL: api.url }, version: "1.5.9", deadline: Date.now() + 5000, stored: async () => ending, fetch: fetchFn })
  assert.deepEqual(data, SUMMARY)
  assert.equal(renewals.length, 1)
  assert.equal(renewals[0].grant_type, "refresh_token")
  assert.equal(renewals[0].refresh_token, "1//refresh")
  assert.ok(api.calls.every(c => c.headers.authorization === "Bearer ya29.fresh"))
  assert.equal(ending.token.access_token, "ya29.live")
})

test("an ADC account's direct quota refresh uses its own OAuth client", async t => {
  const api = await codeAssist(t)
  const oauth = { client_id: "custom-client", client_secret: "custom-secret", token_uri: "https://oauth2.googleapis.com/token" }
  const ending = structuredClone(STORED)
  ending.oauth = oauth
  ending.auth_method = "adc"
  ending.token.expiry = new Date(Date.now() - 1).toISOString()
  const fetchFn = async (url, init) => {
    if (String(url) === oauth.token_uri) {
      const form = new URLSearchParams(init.body)
      assert.equal(form.get("client_id"), oauth.client_id)
      assert.equal(form.get("client_secret"), oauth.client_secret)
      assert.equal(form.get("refresh_token"), ending.token.refresh_token)
      return new Response(JSON.stringify({ access_token: "adc-fresh", token_type: "Bearer", expires_in: 3600 }), { headers: { "Content-Type": "application/json" } })
    }
    return fetch(url, init)
  }
  const data = await readQuotaDirect({ env: { CLOUD_CODE_URL: api.url }, version: "1.5.10", deadline: Date.now() + 5000, stored: async () => ending, fetch: fetchFn })
  assert.deepEqual(data, SUMMARY)
  assert.ok(api.calls.every(call => call.headers.authorization === "Bearer adc-fresh" && call.headers["user-agent"].endsWith("auth_method=adc)")))
  assert.equal(ending.token.access_token, STORED.token.access_token)
})

test("a direct read that fails leaves the region refusal standing: unknown, never zero or full", async t => {
  for (const [answer, stored] of [
    [{ retrieveUserQuotaSummary: [403, { error: { code: 403, message: "secret@example.com" } }] }, STORED],
    [{ loadCodeAssist: [200, { ...LOAD, cloudaicompanionProject: undefined }] }, STORED],
    [{ retrieveUserQuotaSummary: [200, { groups: [] }] }, STORED],
    [{}, null],
  ]) {
    const api = await codeAssist(t, answer)
    const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: "", TEST_FAILURE_REPORT: REFUSED, TEST_VERSION: "1.5.9", CLOUD_CODE_URL: api.url })
    const quota = o => readQuotaDirect({ ...o, stored: async () => stored })
    const result = await createUsageReader(() => f.executable, { ...f.options, quota })()
    assert.deepEqual(result.windows, [])
    assert.equal(result.signIn, "kept")
    assert.match(result.error, /not eligible/)
    assert.doesNotMatch(result.error, /secret/)
  }
})

// plugins#1234 (qiankun229): agy run for usage with an ended access token
// renews it first, and when that failed for a moment (a DNS miss at
// Windows startup, a 10s keyring timeout) it opened Google's sign-in in the
// browser. With such a token agy -p isn't run: the quota is read directly.
test("an ended or ending access token with a refresh token is read without running agy -p", async t => {
  for (const ends of [1, 1_000_000 + 60_000]) {
    const f = await fixture(t, { TEST_VERSION: "1.5.9" })
    const asked = []
    const quota = async o => { asked.push(o.version); return SUMMARY }
    const stored = { state: "present", fp: "ended", canRenew: true, expiresAt: ends, expired: ends === 1 }
    const read = createUsageReader(() => f.executable, { ...f.options, quota, now: () => 1_000_000, signIn: async () => stored })
    const result = await read()
    assert.equal(result.error, undefined)
    assert.equal(result.signIn, "kept")
    assert.equal(result.windows.length, 2)
    assert.deepEqual(asked, ["1.5.9"])
    assert.deepEqual((await f.logs()).map(l => l.args[0]), ["--version"])
    await f.assertClean()
  }
  // a token with time left still goes through agy
  const f = await fixture(t)
  let asked = 0
  const stored = { state: "present", fp: "live", canRenew: true, expiresAt: 1_000_000 + 10 * 60_000, expired: false }
  const read = createUsageReader(() => f.executable, { ...f.options, quota: async () => { asked++; return SUMMARY }, now: () => 1_000_000, signIn: async () => stored })
  assert.equal((await read()).windows.length, 1)
  assert.equal(asked, 0)
  assert.deepEqual((await f.logs()).map(l => l.args[0]), ["--version", "-p"])
})

test("a renewal that fails for a moment backs off and keeps the sign-in; one Google refuses asks for a new sign-in", async t => {
  forgetStoredSignIn({ dead: true })
  t.after(() => forgetStoredSignIn({ dead: true }))
  const f = await fixture(t)
  let clock = 1_000_000
  let fail = () => { throw new TypeError("fetch failed: getaddrinfo ENOTFOUND oauth2.googleapis.com") }
  let asked = 0
  const quota = async () => { asked++; return fail() }
  const stored = { state: "present", fp: "blip", canRenew: true, expiresAt: 1, expired: true }
  const read = createUsageReader(() => f.executable, { ...f.options, quota, now: () => clock, signIn: async () => stored })
  const first = await read()
  assert.equal(first.signIn, "kept")
  assert.match(first.error, /network or proxy/)
  assert.equal((await read()).signIn, "kept")
  assert.equal(asked, 1, "held until the backoff ends")
  clock += 10 * 60 * 1000
  fail = () => SUMMARY
  const back = await read()
  assert.equal(back.windows.length, 2)
  assert.equal(back.signIn, "kept")
  assert.ok((await f.logs()).every(l => l.args[0] === "--version"), "agy -p never ran")
  // Google refusing the refresh token: the sign-in is over, and nothing runs for it again
  const refused = { ...stored, fp: "revoked" }
  const api = async () => new Response(JSON.stringify({ error: "invalid_grant", error_description: "Token has been expired or revoked." }), { status: 400 })
  const ended = structuredClone(STORED)
  ended.token.expiry = new Date(Date.now() - 60_000).toISOString()
  const read2 = createUsageReader(() => f.executable, {
    ...f.options, now: () => clock, signIn: async () => refused,
    quota: o => readQuotaDirect({ ...o, stored: async () => ended, fetch: api }),
  })
  const over = await read2()
  assert.equal(over.signIn, "expired")
  assert.match(over.error, /Sign in again/)
  clock += 7 * 60 * 60 * 1000
  assert.equal((await read2()).signIn, "expired")
  await f.assertClean()
})

test("the direct read's renewal: invalid_grant is a sign-in that no longer works, anything else a failed read", async t => {
  const ended = structuredClone(STORED)
  ended.token.expiry = new Date(Date.now() - 60_000).toISOString()
  for (const [status, body, kind] of [
    [400, { error: "invalid_grant" }, "auth"],
    [401, { error: "invalid_grant" }, "auth"],
    [400, { error: "invalid_request" }, ""],
    [503, { error: "backendError" }, ""],
    [500, "not json", ""],
  ]) {
    const fetchFn = async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
    await assert.rejects(readQuotaDirect({ env: {}, version: "1.5.9", deadline: Date.now() + 5000, stored: async () => ended, fetch: fetchFn }),
      e => e.kind === kind && /sign-in/.test(e.message), `${status} ${JSON.stringify(body)}`)
  }
})

test("only a region refusal reads the quota directly", async t => {
  for (const error of [
    "Eligibility check failed: EOF",
    "Authentication required",
    "quota request timed out",
  ]) {
    let asked = 0
    const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: "", TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error }) })
    const result = await createUsageReader(() => f.executable, { ...f.options, quota: async () => { asked++; return SUMMARY } })()
    assert.deepEqual(result.windows, [])
    assert.equal(asked, 0, error)
  }
})
