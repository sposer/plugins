import { cannotSignIn, isDead, noteDead, storedSignIn } from "./signin.mjs"
import { SIGN_IN_TALK, UsageError, withoutDiagnostics } from "./usage-errors.mjs"
import { fetchUsage } from "./usage-fetch.mjs"

export {
  ACCOUNT_DISABLED_REFUSED,
  LICENSE_REFUSED,
  VERIFY_ADVICE,
  agyRefusal,
  verifyLinkIn,
  verifyRefused,
} from "./usage-errors.mjs"
export { parseUsageReport } from "./usage-report.mjs"
export { quotaUserAgent, readQuotaDirect } from "./usage-direct.mjs"
export { fetchUsage } from "./usage-fetch.mjs"

// A read that failed isn't run again for this long, doubled for each
// failure in a row, up to BACKOFF_MOST: agy is a process of its own, and one
// that fails every few minutes all day helps nobody.
const BACKOFF_FIRST_MS = 10 * 60 * 1000
const BACKOFF_MOST_MS = 6 * 60 * 60 * 1000

function backoff(n) {
  return Math.min(BACKOFF_FIRST_MS * 2 ** Math.max(0, Math.min(n, 20) - 1), BACKOFF_MOST_MS)
}

const NEEDS_SIGN_IN = "Sign in again from this account's Sign in in magpie, or run `agy` in a terminal; magpie doesn't run agy for usage until then."

// No completed-result cache: sequential refreshes must see account/allowance changes.
// What is kept is what keeps agy from being run when it can't answer:
// - agy's stored sign-in is read first (signin.mjs), and agy isn't run when
//   there is none, or it has ended with nothing to renew it: the read says
//   the sign-in has expired (signIn "expired"), which magpie shows on the
//   account, and nothing starts a Google sign-in in the background.
// - while its access token has ended with a refresh token to renew it, agy
//   -p isn't run either: the quota is read directly (fetchUsage's direct),
//   so a renewal that fails for a moment can't start one (plugins#1234).
// - an explicit authentication rejection, or an ended token hanging silently
//   or with sign-in talk, blocks further background runs for that credential.
//   Diagnostic-only output isn't evidence of a browser sign-in.
// - any other failure isn't run again for backoff(n).
export function createUsageReader(resolveAgy, options = {}) {
  const { signIn = () => storedSignIn(), now = () => Date.now(), ...fetchOptions } = options
  const pending = new Map()
  let held = null
  let saidExpired = false
  const expired = (why) => {
    saidExpired = true
    return { windows: [], error: `${why}. ${NEEDS_SIGN_IN}`, signIn: "expired" }
  }
  return async () => {
    let stored
    try { stored = await signIn() } catch { stored = { state: "unknown" } }
    const why = cannotSignIn(stored)
    if (why) return expired(why)
    if (isDead(stored)) return expired("agy's sign-in no longer works")
    const key = stored?.state === "present" ? stored.fp : "unknown"
    if (held && held.key === key && now() < held.until) {
      return { windows: [], error: held.error, signIn: held.auth ? "expired" : "kept" }
    }
    try {
      const agy = resolveAgy()
      // an access token that has ended or ends within two minutes, with a
      // refresh token: read without running agy (fetchUsage's direct)
      const direct = stored?.state === "present" && stored.canRenew && stored.expiresAt > 0 && stored.expiresAt - now() < 2 * 60 * 1000
      if (!pending.has(agy)) {
        const query = fetchUsage(agy, { ...fetchOptions, direct }).finally(() => {
          if (pending.get(agy) === query) pending.delete(agy)
        })
        pending.set(agy, query)
      }
      const result = { ...structuredClone(await pending.get(agy)), signIn: saidExpired ? "renewed" : "kept" }
      held = null
      saidExpired = false
      return result
    } catch (error) {
      const message = error instanceof UsageError ? error.message : "agy usage query failed. Check the CLI and temporary-directory permissions."
      if (error?.kind === "cancel") return { windows: [], error: message, signIn: "kept" }
      const output = String(error.output ?? "")
      const auth = error?.kind === "auth" || error?.kind === "timeout" && stored?.state === "present" && stored.expired &&
        (!output.trim() || SIGN_IN_TALK.test(withoutDiagnostics(output)))
      if (auth && stored?.state === "present") {
        noteDead(stored)
        return expired("agy's sign-in no longer works")
      }
      const n = held?.key === key ? held.n + 1 : 1
      held = { key, n, until: now() + backoff(n), error: message, auth }
      if (auth) saidExpired = true
      return { windows: [], error: message, signIn: auth ? "expired" : "kept" }
    }
  }
}
