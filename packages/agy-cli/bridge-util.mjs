import { createHash } from "node:crypto"

const NO_RETRY_HEADERS = { "x-should-retry": "false" }

export class UnsupportedContent extends Error {
  constructor(what, hint) {
    super(`agy bridge: ${what} is not supported${hint ? `. ${hint}` : ""}`)
    this.statusCode = 400
  }
}

export function positiveTimeout(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function configuredTimeout(name, fallback) {
  return Object.hasOwn(process.env, name)
    ? positiveTimeout(process.env[name], fallback)
    : fallback
}

export function digest(value) {
  return createHash("sha256").update(value).digest("hex")
}

export function stableJSON(value) {
  return JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item)
}

export function tokenCount(value) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(number))) : 0
}

// Only permanent tool-history 400s opt out of retries. Magpie header forwarding
// has not been verified; busy responses and existing 409s retain their semantics.
// `extra` merges diagnostic fields (attempts, turn_id) into the error object.
export function jsonError(status, message, code, { extra, headers, noRetry = false } = {}) {
  return new Response(
    JSON.stringify({
      type: "error",
      error: { type: status === 400 ? "invalid_request_error" : status === 403 ? "permission_error" : "api_error",
        ...(code ? { code } : {}), message: String(message || "unknown error"), ...(extra ?? {}) },
    }),
    { status, headers: { "Content-Type": "application/json",
      ...(status === 400 && noRetry ? NO_RETRY_HEADERS : {}), ...(headers ?? {}) } },
  )
}
