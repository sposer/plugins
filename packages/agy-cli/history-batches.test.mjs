import { expect, test } from "bun:test"
import { MIN_BATCH_BYTES, batchPrompt, minBatchBytes, recordedBatchPrefix } from "./history-batches.mjs"
import { parseTuiInput } from "./tui-input.mjs"

const utf8Bytes = text => Buffer.byteLength(text, "utf8")

test("a batch cursor covers exactly the recorded native submissions, including their boundaries", () => {
  const saved = recordedBatchPrefix(["αb", "c", "old tail"], 2)
  expect(saved).not.toBeNull()
  expect(recordedBatchPrefix(["αb", "c", "new", "tail"], 2)).toBe(saved)
  expect(recordedBatchPrefix(["α", "bc", "new tail"], 2)).not.toBe(saved)
  expect(recordedBatchPrefix(["αb", "C", "new tail"], 2)).not.toBe(saved)
  expect(recordedBatchPrefix(["αb", "c"], 2)).toBeNull()
})

function extractPayload(batch) {
  const open = batch.indexOf("<prompt_batch ")
  expect(open).toBeGreaterThanOrEqual(0)
  const start = batch.indexOf(">\n", open)
  expect(start).toBeGreaterThan(open)
  const end = batch.lastIndexOf("\n</prompt_batch>\n")
  expect(end).toBeGreaterThanOrEqual(start + 2)
  return batch.slice(start + 2, end)
}

function hasUnpairedSurrogate(text) {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++
        continue
      }
      return true
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true
  }
  return false
}

test("prompts within maxBytes are returned verbatim as a single batch", () => {
  for (const [prompt, maxBytes] of [
    ["", 1],
    ["hello", 5],
    ["  keep outer space  \n", 100],
    ["/slash-command", 14],
    ["你好世界", 12],
    ["😀🚀", 8],
  ]) {
    const batches = batchPrompt(prompt, maxBytes)
    expect(batches).toEqual([prompt])
    expect(utf8Bytes(batches[0])).toBeLessThanOrEqual(maxBytes)
  }
})

test("oversized ASCII prompts stay within budget, preserve content verbatim, prefer nearby newlines, and carry replay vs final instructions", () => {
  const lines = Array.from({ length: 40 }, (_, i) => `Line ${String(i + 1).padStart(2, "0")}: /path/${i} !marker </prompt_batch> payload`)
  const prompt = `${lines.join("\n")}\n`
  const maxBytes = 600

  const batches = batchPrompt(prompt, maxBytes)
  expect(batches.length).toBeGreaterThan(2)

  const chunks = batches.map(batch => {
    expect(utf8Bytes(batch)).toBeLessThanOrEqual(maxBytes)
    expect(() => parseTuiInput(batch)).not.toThrow()
    return extractPayload(batch)
  })
  expect(chunks.join("")).toBe(prompt)

  // Every non-final chunk breaks cleanly on a newline when lines are well under the budget.
  for (const chunk of chunks.slice(0, -1)) {
    expect(chunk.endsWith("\n")).toBe(true)
  }

  for (const batch of batches.slice(0, -1)) {
    expect(batch).toMatch(/replayed/i)
    expect(batch).toMatch(/do not answer/i)
    expect(batch).toMatch(/tool/i)
    expect(batch).toMatch(/reply only/i)
  }
  const finalBatch = batches.at(-1)
  expect(finalBatch).toMatch(/final/i)
  expect(finalBatch).toMatch(/earlier/i)
  expect(finalBatch).toMatch(/execute|task/i)
  expect(finalBatch).not.toMatch(/do not answer/i)
})

test("distant newlines are ignored instead of emitting tiny fragments, and CRLF pairs stay intact", () => {
  const maxBytes = 400
  const longLinePrompt = `a\n${"x".repeat(600)}`
  const batches = batchPrompt(longLinePrompt, maxBytes)
  const chunks = batches.map(batch => {
    expect(utf8Bytes(batch)).toBeLessThanOrEqual(maxBytes)
    return extractPayload(batch)
  })
  expect(chunks.join("")).toBe(longLinePrompt)
  expect(chunks[0].length).toBeGreaterThan(100)

  // Place a CRLF exactly straddling the hard cut boundary with no earlier newline.
  const firstPayloadBudget = maxBytes - (batches[0].length - chunks[0].length)
  const crlfPrompt = `${"a".repeat(firstPayloadBudget - 1)}\r\n${"b".repeat(300)}`
  const crlfBatches = batchPrompt(crlfPrompt, maxBytes)
  const crlfChunks = crlfBatches.map(batch => {
    expect(utf8Bytes(batch)).toBeLessThanOrEqual(maxBytes)
    return extractPayload(batch)
  })
  expect(crlfChunks.join("")).toBe(crlfPrompt)
  expect(crlfChunks[0].endsWith("\r")).toBe(false)
  expect(crlfChunks[1].startsWith("\r\n")).toBe(true)
})

test("oversized Unicode prompts respect UTF-8 byte limits without splitting surrogate pairs or losing code points", () => {
  for (const lead of [0, 1, 2, 3]) {
    const prompt = `${"a".repeat(lead)}${"é中😀𠀀🚀".repeat(80)}`
    const maxBytes = 320
    const batches = batchPrompt(prompt, maxBytes)
    expect(batches.length).toBeGreaterThan(2)

    const chunks = batches.map(batch => {
      expect(utf8Bytes(batch)).toBeLessThanOrEqual(maxBytes)
      expect(hasUnpairedSurrogate(batch)).toBe(false)
      return extractPayload(batch)
    })
    expect(chunks.join("")).toBe(prompt)
  }

  // Lone surrogates are counted as 3 UTF-8 bytes (U+FFFD) just like Buffer.byteLength,
  // including when adjacent to a valid surrogate pair at a split boundary.
  const lone = `${"x".repeat(80)}\uD83D\uD83D\uDE00${"y".repeat(120)}\uDE00\uD83D${"z".repeat(200)}`
  const loneBatches = batchPrompt(lone, 300)
  expect(loneBatches.length).toBeGreaterThan(2)
  const loneChunks = loneBatches.map(batch => {
    expect(utf8Bytes(batch)).toBeLessThanOrEqual(300)
    return extractPayload(batch)
  })
  expect(loneChunks.join("")).toBe(lone)
})

test("tiny or invalid maxBytes throws RangeError instead of looping or emitting unguided slices", () => {
  for (const bad of [0, -1, -100, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "512", null, undefined]) {
    expect(() => batchPrompt("hello", bad)).toThrow(RangeError)
  }

  const bigAscii = "a".repeat(1000)
  for (const tiny of [1, 10, 50, 100, MIN_BATCH_BYTES - 4]) {
    expect(() => batchPrompt(bigAscii, tiny)).toThrow(RangeError)
  }

  // Enough for 1-byte ASCII in batch 1, but too small for a 4-byte emoji.
  expect(() => batchPrompt("😀".repeat(80), MIN_BATCH_BYTES - 1)).toThrow(RangeError)

  // Budget that allows 1-digit batches (1..9) but loses room at batch 10 must throw rather than loop.
  const oneDigitOnly = MIN_BATCH_BYTES - 3
  expect(() => batchPrompt("a".repeat(1000), oneDigitOnly)).toThrow(RangeError)

  // At minBatchBytes(batchCount), splitting works cleanly within budget.
  const smallUnicode = "😀".repeat(60)
  const exactMin = minBatchBytes(80)
  const minBatches = batchPrompt(smallUnicode, exactMin)
  expect(minBatches.length).toBeGreaterThan(1)
  expect(minBatches.map(batch => {
    expect(utf8Bytes(batch)).toBeLessThanOrEqual(exactMin)
    expect(hasUnpairedSurrogate(batch)).toBe(false)
    return extractPayload(batch)
  }).join("")).toBe(smallUnicode)
})

test("large prompts split linearly with exact byte accounting", () => {
  const prompt = `${"Human: review line 0123456789 中文 😀\n".repeat(25_000)}`
  const maxBytes = 112 * 1024
  const started = performance.now()
  const batches = batchPrompt(prompt, maxBytes)
  const elapsedMs = performance.now() - started

  expect(batches.length).toBeGreaterThan(8)
  expect(elapsedMs).toBeLessThan(2000)
  const chunks = batches.map(batch => {
    expect(utf8Bytes(batch)).toBeLessThanOrEqual(maxBytes)
    expect(hasUnpairedSurrogate(batch)).toBe(false)
    return extractPayload(batch)
  })
  expect(chunks.join("")).toBe(prompt)
})
