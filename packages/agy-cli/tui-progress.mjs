import path from "node:path"
import { BinaryReader } from "@bufbuild/protobuf/wire"

export const POLL_MS = 200
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

// AGY 1.6.4, step_format 0: Step.20 is the planner, its .3 and .1 are
// cumulative thinking and text. In particular .8 is NOT another text part.
function fields(bytes, ...wanted) {
  const reader = new BinaryReader(bytes)
  const result = new Map()
  while (reader.pos < reader.len) {
    const [tag, wire] = reader.tag()
    if (!wanted.includes(tag)) reader.skip(wire, tag)
    else {
      if (wire !== 2 || result.has(tag)) throw new Error("unexpected planner field")
      result.set(tag, reader.bytes())
    }
  }
  return result
}

function decode(payload) {
  try {
    const planner = fields(payload, 20).get(20)
    if (!planner) return
    const parts = fields(planner, 3, 1)
    return { thinking: utf8.decode(parts.get(3)), text: utf8.decode(parts.get(1)) }
  } catch {
    // Unknown or incomplete snapshots cannot supply reply text.
  }
}

// Do not copy an unchanged BLOB into JS or hold a read transaction across polls.
async function activePlanner(file, index, bytes, stream) {
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(file, { readonly: true })
    try {
      db.exec("PRAGMA busy_timeout = 0")
      const payload = stream ? ", CASE WHEN step_format = 0 THEN step_payload END AS payload" : ""
      return db.query(`SELECT idx, length(step_payload) AS bytes ${payload} FROM steps
        WHERE idx = (SELECT max(idx) FROM steps) AND step_type = 15 AND status = 8
          AND (idx > ? OR (idx = ? AND length(step_payload) > ?))`).get(index, index, bytes)
    } finally {
      db.close()
    }
  } catch {
    // A missing, busy or incompatible native DB is not evidence of progress.
    return null
  }
}

// decision: renew on growth of the current planner; not terminal activity
// because AGY animates even with no upstream data (ADR-011).
export function plannerProgress(brain, id, inputIndex, timeoutMs) {
  if (!globalThis.Bun || !Number.isSafeInteger(inputIndex) || inputIndex < 0) return () => false
  const file = path.join(path.dirname(brain), "conversations", `${id}.db`)
  const interval = Math.min(5000, timeoutMs / 4)
  let next = performance.now() + interval
  let index = inputIndex, bytes = 0
  return async (deadline, stream) => {
    const now = performance.now()
    // Streaming requests sample on each turn poll. Other requests only need
    // the slower inactivity check. Always check once more before expiry.
    if (!stream && now < next && now < deadline) return false
    next = now + interval
    const row = await activePlanner(file, index, bytes, stream)
    if (!row || row.idx <= inputIndex || !(row.bytes > 0)) return false
    index = row.idx
    bytes = row.bytes
    if (row.payload) {
      const snapshot = decode(row.payload)
      if (snapshot) stream(index, snapshot)
    }
    return true
  }
}
