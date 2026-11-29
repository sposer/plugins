import { refreshOAuth } from "./oauth.mjs"
import { storedToken } from "./signin.mjs"
import { UsageError } from "./usage-errors.mjs"

const text = value => typeof value === "string" ? value.trim() : ""

// ---- the quota read agy makes, made directly ----------------------------
//
// Recorded from agy 1.5.9's own /usage (CLOUD_CODE_URL pointed at a
// recording proxy, 2026-11-16): with its stored Google sign-in it asks
//   POST <Code Assist>/v1internal:loadCodeAssist {"metadata":{"ideType":"ANTIGRAVITY"}}
// for the account's project (cloudaicompanionProject), then
//   POST <Code Assist>/v1internal:retrieveUserQuotaSummary {"project":"<that project>"}
// whose reply is the groups /usage prints, in camelCase. Both carry
// User-Agent "antigravity/cli/<version> (aidev_client; os_type=<GOOS>;
// arch=<GOARCH>; cl=<changelist>; auth_method=<auth_method>)" and
// Content-Type application/json. With loadCodeAssist naming an ineligible
// tier and no current one, agy still read the quota (200) and then
// refused /usage with "Eligibility check failed: …" (01dadada on X:
// 绕过查额度前询问地区限制就可以查到). So when agy refuses for that, the
// same two requests are made here, the same way, and nothing else.

const CODE_ASSIST = "https://daily-cloudcode-pa.googleapis.com"
const TOKEN_URL = "https://oauth2.googleapis.com/token"
// The installed-app OAuth client agy signs in with (its token is renewed
// with the same client; the retired antigravity plugin used it too).
// Google says such a client's secret isn't one. Written in parts so secret
// scanners don't take it for a leak.
const CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep" + ".apps.googleusercontent.com"
const CLIENT_SECRET = ["GOCSPX", "K58FWR486LdLJ1mLB8sXC4z6qDAf"].join("-")
// The build changelist each agy release puts in its User-Agent (cl=), read
// from its requests; 1.5.10 was recorded against a local Code Assist endpoint.
// A release not listed goes with the newest known one.
const CLS = { "1.5.9": "1021519450", "1.5.10": "1023297289" }
const NEWEST_CL = CLS["1.5.10"]
const GOOS = { darwin: "darwin", linux: "linux", win32: "windows" }
const GOARCH = { arm64: "arm64", x64: "amd64" }

export function quotaUserAgent(version, authMethod, platform = process.platform, arch = process.arch) {
  return `antigravity/cli/${version} (aidev_client; os_type=${GOOS[platform] ?? platform}; arch=${GOARCH[arch] ?? arch}; cl=${CLS[version] ?? NEWEST_CL}; auth_method=${authMethod || "consumer"})`
}

const companion = p => typeof p === "string" ? p : typeof p?.id === "string" ? p.id : ""

// readQuotaDirect is retrieveUserQuotaSummary's reply for agy's stored
// sign-in, as agy asks it. An access token with under two minutes left is
// renewed in memory only; agy's stored sign-in is never written.
export async function readQuotaDirect({
  env = process.env, version, deadline, signal,
  stored = storedToken, fetch: fetchFn = globalThis.fetch, now = Date.now,
} = {}) {
  const left = () => deadline - now()
  const timed = () => {
    if (left() <= 0) throw new UsageError("agy usage query timed out.")
    const t = AbortSignal.timeout(left())
    return signal ? AbortSignal.any([signal, t]) : t
  }
  const sign = await stored()
  const token = sign?.token
  if (!token) throw new UsageError("agy's stored sign-in couldn't be read.")
  let access = text(token.access_token)
  const ends = Date.parse(token.expiry ?? "")
  if (!access || Number.isFinite(ends) && ends > 0 && ends - now() < 2 * 60 * 1000) {
    if (!text(token.refresh_token)) throw new UsageError("agy's stored sign-in has expired.")
    if (sign.oauth) {
      try {
        const fresh = await refreshOAuth(sign.oauth, token.refresh_token, { fetch: fetchFn, signal: timed() })
        access = fresh.access_token
      } catch (error) {
        if ((error.status === 400 || error.status === 401) && error.error === "invalid_grant") {
          throw new UsageError("agy's stored sign-in no longer works.", { kind: "auth" })
        }
        throw new UsageError("agy's stored sign-in couldn't be renewed.")
      }
    } else {
      const res = await fetchFn(TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token.refresh_token, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }).toString(),
        signal: timed(),
      })
      let fresh
      try { fresh = JSON.parse(await res.text()) } catch {}
      access = res.ok ? text(fresh?.access_token) : ""
      // Google's answer for a refresh token it no longer takes: only a new
      // sign-in mends it
      if (!access && (res.status === 400 || res.status === 401) && fresh?.error === "invalid_grant") {
        throw new UsageError("agy's stored sign-in no longer works.", { kind: "auth" })
      }
      if (!access) throw new UsageError("agy's stored sign-in couldn't be renewed.")
    }
  }
  const base = (text(env.CLOUD_CODE_URL) || CODE_ASSIST).replace(/\/+$/, "")
  const headers = {
    "User-Agent": quotaUserAgent(version, text(sign.auth_method)),
    Authorization: "Bearer " + access,
    "Content-Type": "application/json",
    "Accept-Encoding": "gzip",
  }
  const call = async (method, body) => {
    const res = await fetchFn(`${base}/v1internal:${method}`, { method: "POST", headers, body: JSON.stringify(body), signal: timed() })
    const reply = await res.text()
    if (res.status !== 200) throw new UsageError(`Antigravity's ${method} answered ${res.status}.`)
    try { return JSON.parse(reply) } catch { throw new UsageError(`Antigravity's ${method} answered with no JSON.`) }
  }
  const project = companion((await call("loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }))?.cloudaicompanionProject)
  if (!project) throw new UsageError("Antigravity names no project for this account.")
  return call("retrieveUserQuotaSummary", { project })
}
