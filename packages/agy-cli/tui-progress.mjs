import path from "node:path"

// AGY 1.6.4 writes an in-flight planner (type 15, status 8) before it
// appends PLANNER_RESPONSE to the transcript. Read only the latest step's
// index and BLOB length. Never hold a read transaction across polls.
async function activePlanner(file) {
  try {
    const { Database } = await import("bun:sqlite")
    const db = new Database(file, { readonly: true })
    try {
      db.exec("PRAGMA busy_timeout = 0")
      return db.query(`SELECT idx, length(step_payload) AS bytes FROM steps
        WHERE idx = (SELECT max(idx) FROM steps) AND step_type = 15 AND status = 8`).get()
    } finally {
      db.close()
    }
  } catch {
    // A missing, busy or incompatible native DB is not evidence of progress.
    return null
  }
}

// decision: renew on growth of the current planner; not terminal activity
// because AGY animates even with no upstream data. The mutable snapshot is
// not a reply stream; revisit when AGY provides ordered TUI output events
// (docs/decisions/011-observe-active-agy-planners.md).
export function plannerProgress(brain, id, inputIndex, timeoutMs) {
  if (!globalThis.Bun || !Number.isSafeInteger(inputIndex) || inputIndex < 0) return () => false
  const file = path.join(path.dirname(brain), "conversations", `${id}.db`)
  // Sample in the existing turn loop, without a timer or a connection in idle PTYs.
  const interval = Math.min(5000, timeoutMs / 4)
  let next = performance.now() + interval
  let index = inputIndex, bytes = 0
  return async deadline => {
    const now = performance.now()
    // Always take a last look for growth between the previous sample and expiry.
    if (now < next && now < deadline) return false
    next = now + interval
    const row = await activePlanner(file)
    if (!row || row.idx <= inputIndex || row.idx < index || !(row.bytes > 0)) return false
    if (row.idx === index && row.bytes <= bytes) return false
    index = row.idx
    bytes = row.bytes
    return true
  }
}
