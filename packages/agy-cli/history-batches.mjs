// Splits an oversized native AGY prompt into sequentially framed batches that
// each stay within maxBytes UTF-8 bytes without altering or dropping payload
// text. Earlier batches instruct the model to acknowledge receipt only; the
// final batch instructs it to read all earlier parts in order and act on the
// full request.

import { createHash } from "node:crypto"

// decision: fingerprint the framed submissions AGY already recorded; not the
// entire planned prompt because an unsent suffix cannot invalidate that prefix.
// Include boundaries: two pastes are two native turns, even for the same text.
export function recordedBatchPrefix(batches, next) {
  if (!Number.isInteger(next) || next < 1 || next >= batches.length) return null
  const hash = createHash("sha256")
  for (let i = 0; i < next; i++) {
    const text = batches[i]
    hash.update(`${Buffer.byteLength(text)}:`).update(text)
  }
  return hash.digest("hex")
}

const MAX_UTF8_CHAR_BYTES = 4
// Prefer a nearby newline break within this trailing window, capped at half the
// payload budget so every batch advances by at least half its payload room and
// the full pass stays linear.
const NEWLINE_WINDOW_BYTES = 8 * 1024

function prefixFrame(index) {
  return {
    head: `[Replayed prompt/history part; more parts follow. Do not answer or call tools yet.]\n<prompt_batch part="${index}">\n`,
    tail: `\n</prompt_batch>\n[End of replayed part ${index}; more parts follow. Do not answer or call tools yet; reply only "OK".]`,
  }
}

function finalFrame(index) {
  return {
    head: `<prompt_batch part="${index}" status="final">\n`,
    tail: `\n</prompt_batch>\n[Final part ${index} received. Read all earlier replayed parts and this part in order as one prompt, then execute the actual task.]`,
  }
}

// Minimum maxBytes required to frame batchCount (at least 2) batches with room
// for any single UTF-8 code point (up to 4 bytes) in every batch.
export function minBatchBytes(batchCount = 2) {
  if (typeof batchCount !== "number" || !Number.isSafeInteger(batchCount) || batchCount < 2) {
    throw new RangeError("batchCount must be a safe integer >= 2")
  }
  const lastPrefix = prefixFrame(batchCount - 1)
  const final = finalFrame(batchCount)
  return Math.max(
    lastPrefix.head.length + lastPrefix.tail.length,
    final.head.length + final.tail.length,
  ) + MAX_UTF8_CHAR_BYTES
}

export const MIN_BATCH_BYTES = minBatchBytes(2)

// Finds the slice end from start within payloadBudget UTF-8 bytes without
// splitting a UTF-8 code point or UTF-16 surrogate pair, preferring a nearby
// newline when one falls in the trailing window.
function sliceChunk(prompt, start, payloadBudget) {
  const len = prompt.length
  const minNewlineBytes = Math.max(Math.ceil(payloadBudget / 2), payloadBudget - NEWLINE_WINDOW_BYTES)
  let i = start
  let used = 0
  let lastNewlineEnd = -1
  let lastNewlineBytes = 0
  let firstCharBytes = 0

  while (i < len) {
    const code = prompt.charCodeAt(i)
    let step = 1
    let bytes = 3
    if (code < 0x80) {
      bytes = 1
    } else if (code < 0x800) {
      bytes = 2
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = prompt.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2
        bytes = 4
      }
    }
    if (i === start) firstCharBytes = bytes
    if (used + bytes > payloadBudget) break
    used += bytes
    i += step
    if (code === 0x0a) {
      lastNewlineEnd = i
      lastNewlineBytes = used
    }
  }

  if (i === start) return { end: start, bytes: 0, neededBytes: firstCharBytes }

  if (lastNewlineEnd > start && lastNewlineBytes >= minNewlineBytes) {
    return { end: lastNewlineEnd, bytes: lastNewlineBytes }
  }

  // Keep a CRLF sequence intact at the split boundary when a non-empty prefix remains.
  if (i < len && i - 1 > start && prompt.charCodeAt(i - 1) === 0x0d && prompt.charCodeAt(i) === 0x0a) {
    return { end: i - 1, bytes: used - 1 }
  }

  return { end: i, bytes: used }
}

// decision: refuse with RangeError when maxBytes cannot fit the framing plus
// payload of a split batch; not strip framing to emit raw slices because an
// unframed earlier batch could be answered or acted on as a standalone prompt.
export function batchPrompt(prompt, maxBytes) {
  if (typeof prompt !== "string") throw new TypeError("prompt must be a string")
  if (typeof maxBytes !== "number" || !Number.isFinite(maxBytes)) {
    throw new RangeError("maxBytes must be a finite positive number")
  }
  const limit = Math.floor(maxBytes)
  if (limit < 1) throw new RangeError("maxBytes must be at least 1")

  const totalBytes = Buffer.byteLength(prompt, "utf8")
  if (totalBytes <= limit) return [prompt]

  const batches = []
  let pos = 0
  let consumedBytes = 0

  for (let index = 1; ; index++) {
    const remainingBytes = totalBytes - consumedBytes
    const final = finalFrame(index)
    const finalOverhead = final.head.length + final.tail.length
    if (remainingBytes + finalOverhead <= limit) {
      batches.push(final.head + prompt.slice(pos) + final.tail)
      return batches
    }

    const prefix = prefixFrame(index)
    const prefixOverhead = prefix.head.length + prefix.tail.length
    const payloadBudget = limit - prefixOverhead
    if (payloadBudget < 1) {
      throw new RangeError(
        `maxBytes (${limit}) is too small to split prompt at batch ${index}; need at least ${prefixOverhead + 1} UTF-8 bytes (${MIN_BATCH_BYTES} for any UTF-8 code point)`,
      )
    }

    const { end, bytes, neededBytes } = sliceChunk(prompt, pos, payloadBudget)
    if (end === pos) {
      throw new RangeError(
        `maxBytes (${limit}) is too small to fit the next UTF-8 code point at batch ${index}; need at least ${prefixOverhead + neededBytes} UTF-8 bytes`,
      )
    }

    batches.push(prefix.head + prompt.slice(pos, end) + prefix.tail)
    pos = end
    consumedBytes += bytes
  }
}
