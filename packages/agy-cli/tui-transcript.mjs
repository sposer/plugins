import fs from "node:fs/promises"
import path from "node:path"
import { StringDecoder } from "node:string_decoder"

const MAX_TRANSCRIPT = 32 * 1024 * 1024
// How AGY 1.5.20 records a call that the session's hook (tool-gate.mjs) denied.
const HOOK_DENIED = "tool call denied by pre-tool hook: "
// How AGY 1.5.25 records a call of a declared client tool when the live
// executor ran without registering MCP tools.
const UNKNOWN_TOOL = /^unknown tool:\s*"([^"]+)"(?:$|[:\s])/

function tuiError(message, statusCode = 502) {
  return Object.assign(new Error(`agy bridge: ${message}`), { statusCode })
}

function isFailureRow(row) {
  return Boolean(row.error || /^(?:ERROR|FAILED|INVALID|CANCEL(?:L?ED)|ABORTED)$/.test(row.status) || row.type === "ERROR")
}

function rowFailure(row) {
  return Object.assign(tuiError("the native TUI turn failed"), { nativeError: {
    source: "transcript", type: row.type, status: row.status,
    ...(typeof row.error === "string" ? { message: row.error.slice(0, 8192) } : {}),
  } })
}

function unknownClientTool(row, name) {
  return Object.assign(tuiError(`the native TUI did not register the client tool "${name}"`, 502), {
    code: "tools_not_loaded",
    nativeError: {
      source: "transcript", type: row.type, status: row.status,
      message: row.error.slice(0, 8192),
    },
  })
}

export const transcriptFile = (brain, id) =>
  path.join(brain, id, ".system_generated", "logs", "transcript_full.jsonl")

export async function assertTranscriptExists(brain, id) {
  // AGY would start a new conversation in place of one that is gone.
  await fs.access(transcriptFile(brain, id)).catch(() => {
    throw tuiError("the kept native conversation is gone")
  })
}

const tokens = (row, key) => Number.isSafeInteger(row[key]) && row[key] >= 0 ? row[key] : 0

// AGY 1.5.18 and 1.5.19 can expand pasted tabs to four spaces on short inputs.
const expandTabs = text => text.replaceAll("\t", "    ")

const codePoint = (text, at) => {
  const code = text.codePointAt(at)
  return code === undefined ? "end" : `U+${code.toString(16).toUpperCase().padStart(4, "0")}`
}

// decision: let the recorded request omit non-ASCII characters; not list the
// characters AGY drops because 1.5.19 drops format, private-use, unassigned and
// replacement characters by its own Unicode tables, which can differ from this
// runtime's. ASCII text still matches in order, so a request AGY cut and marked
// "<truncated N bytes>" does not pass.
// Returns where the recorded request departs from the submitted one, without either text.
function departure(expected, actual) {
  let j = 0
  for (let i = 0; i < expected.length; i++) {
    const code = expected.charCodeAt(i)
    if (code === actual.charCodeAt(j)) j++
    else if (code < 0x80) {
      return { expected_chars: expected.length, recorded_chars: actual.length, at: i,
        expected: codePoint(expected, i), recorded: codePoint(actual, j) }
    }
  }
  return null
}

// Transcript rows own completion, step identity and usage. An active planner
// may have already delivered a prefix of each channel (ADR-012).
// Reads the rows AGY appends for the submitted turn, from the last read offset.
// In a resumed conversation, the requests of its earlier turns are passed over.
export class Transcript {
  #brain
  #file
  #offset = 0
  #decoder = new StringDecoder("utf8")
  // A partially written last row is not part of the turn yet.
  #carry = ""
  #requests
  #allowedToolCalls
  #observer
  #clientToolSteps
  #outputThrough = 0
  #active
  // Calls of AGY's own tools that AGY has not yet recorded as refused.
  #refusing = 0
  #reply
  #earlier
  #passed
  #matched
  #reading = Promise.resolve()
  #error

  constructor(brain, prompt, allowedToolCalls, observer = {}, resume, inputSteps) {
    this.#brain = brain
    this.#observer = observer
    const steps = Array.isArray(inputSteps) ? inputSteps : []
    this.#requests = [
      { source: "USER_EXPLICIT", expected: expandTabs(`<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`) },
      ...steps.map(step => ({ source: "SYSTEM_SDK", expected: expandTabs(`<USER_REQUEST>\n${step}\n</USER_REQUEST>`) })),
    ]
    this.#allowedToolCalls = allowedToolCalls
    if (resume) {
      this.id = resume.id
      this.#file = transcriptFile(brain, resume.id)
    }
    this.#earlier = resume?.inputs ?? 0
    this.#reset()
    // On a hot turn in the same live session, resume from the last complete byte
    // offset instead of rescanning earlier turns. A shorter rewrite resets to 0.
    if (resume && Number.isSafeInteger(resume.offset) && resume.offset > 0) {
      this.#offset = resume.offset
      this.#passed = this.#earlier
    }
  }

  #reset() {
    this.#offset = 0
    this.#decoder = new StringDecoder("utf8")
    this.#carry = ""
    this.#reply = undefined
    this.#refusing = 0
    this.#clientToolSteps = new Map()
    this.#passed = 0
    this.#matched = 0
    this.inputIndex = undefined
    this.submitted = false
    this.usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, steps: 0, toolCalls: 0 }
  }

  // decision: append per channel, thinking first for simultaneous changes;
  // not infer interleaving because the same planner bytes represent different
  // part orders. Revisit when AGY persists ordered parts (ADR-012).
  sample(index, snapshot) {
    if (!this.submitted || index <= this.inputIndex || this.#carry || this.#reply) return
    if (this.#active && this.#active.index !== index) return
    const sent = this.#active ?? { index, thinking: "", text: "" }
    for (const key of ["thinking", "text"]) {
      const value = snapshot[key]
      if (value.length <= sent[key].length || !value.startsWith(sent[key])) continue
      if (this.#observer.delta?.(key, value.slice(sent[key].length))) {
        sent[key] = value
        this.#active = sent
      }
    }
  }

  #remaining(row) {
    const output = { thinking: typeof row.thinking === "string" ? row.thinking : "",
      text: typeof row.content === "string" ? row.content : "" }
    const sent = this.#active
    if (!sent || row.step_index < sent.index) return output
    if (row.step_index !== sent.index || !output.thinking.startsWith(sent.thinking) || !output.text.startsWith(sent.text)) {
      throw tuiError("the completed planner differs from its streamed output")
    }
    this.#active = undefined
    return { thinking: output.thinking.slice(sent.thinking.length), text: output.text.slice(sent.text.length) }
  }

  // Requests in the conversation recorded so far.
  get inputs() {
    return this.#passed + this.#matched
  }

  // Byte offset after the last complete line read, or 0 if a partial line is buffered.
  get offset() {
    return this.#carry ? 0 : this.#offset
  }

  // True when a multi-step turn recorded at least one input but not all steps.
  get partialSubmission() {
    return this.#matched > 0 && !this.submitted
  }

  // Returns whether new rows were read. Concurrent callers wait in order so
  // an on-demand check and the poll loop never advance the offset twice.
  async read() {
    const previous = this.#reading
    let release
    this.#reading = new Promise(resolve => { release = resolve })
    await previous
    try {
      return await this.#readOnce()
    } finally {
      release()
    }
  }

  async #readOnce() {
    if (this.#error) throw this.#error
    try {
      if (!this.#file) {
        const dirs = (await fs.readdir(this.#brain, { withFileTypes: true })).filter(entry => entry.isDirectory() &&
          /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(entry.name))
        if (!dirs.length) return false
        if (dirs.length !== 1) throw tuiError("more than one native TUI conversation was created")
        this.id = dirs[0].name
        this.#file = transcriptFile(this.#brain, this.id)
      }
      const stat = await fs.stat(this.#file)
      if (!stat.isFile() || stat.size > MAX_TRANSCRIPT) throw tuiError("the native TUI transcript is too large or invalid")
      // AGY appends rows. A shorter file was rewritten, so read it again from the start.
      if (stat.size < this.#offset) this.#reset()
      if (stat.size === this.#offset) return false
      const handle = await fs.open(this.#file, "r")
      let read
      try {
        const buffer = Buffer.alloc(stat.size - this.#offset)
        read = (await handle.read(buffer, 0, buffer.length, this.#offset)).bytesRead
        this.#offset += read
        this.#feed(this.#decoder.write(buffer.subarray(0, read)))
      } finally {
        await handle.close()
      }
      return read > 0
    } catch (err) {
      if (err.code !== "ENOENT") {
        this.#error = err
        throw err
      }
      return false
    }
  }

  #feed(text) {
    const lines = (this.#carry + text).split("\n")
    this.#carry = lines.pop()
    for (const line of lines) if (line) this.#row(JSON.parse(line))
  }

  #row(row) {
    if (row.type === "USER_INPUT") {
      if (this.#passed < this.#earlier) {
        this.#passed++
        return
      }
      if (this.submitted) {
        throw tuiError("the native TUI transcript did not match the submitted turn")
      }
      const step = this.#requests[this.#matched]
      if (row.source !== step.source || row.status !== "DONE") {
        throw tuiError("the native TUI transcript did not match the submitted turn")
      }
      const detail = departure(step.expected, expandTabs(typeof row.content === "string" ? row.content : ""))
      if (detail) throw Object.assign(tuiError("the native TUI transcript did not match the submitted turn"), { transcript: detail })
      this.#matched++
      if (this.#matched === this.#requests.length) {
        this.inputIndex = row.step_index
        this.submitted = true
      }
      return
    }
    if (!this.submitted) {
      if (this.#matched === 0) return
      if (isFailureRow(row)) throw rowFailure(row)
      if (row.type === "PLANNER_RESPONSE") {
        throw tuiError("the native TUI transcript did not match the submitted turn")
      }
      return
    }
    // AGY fails a call of its own tools before it runs, by the session's hook
    // or its own argument check, and the model goes on in the same turn.
    if (this.#refusing && row.type === "GENERIC" && typeof row.error === "string" &&
        (row.status === "ERROR" && row.error.startsWith(HOOK_DENIED) ||
         row.status === "INVALID" && row.error.startsWith("invalid arguments"))) {
      this.#refusing--
      return
    }
    const ordinal = this.#clientToolSteps.get(row.step_index)
    if (ordinal !== undefined && row.type === "GENERIC" && row.source === "MODEL") {
      const returned = this.#observer.toolReturned?.(ordinal)
      // AGY records a client result with isError as a failed tool step, not
      // a failed turn. Its model can still proceed with that function response.
      if (returned && (row.status === "DONE" || (row.status === "ERROR" && returned.isError))) {
        this.#observer.toolRecorded?.(ordinal)
        this.#clientToolSteps.delete(row.step_index)
        return
      }
    }
    if (row.type === "GENERIC" && row.status === "INVALID" && typeof row.error === "string") {
      const unknown = UNKNOWN_TOOL.exec(row.error)?.[1]
      if (unknown && this.#allowedToolCalls.has(unknown)) throw unknownClientTool(row, unknown)
    }
    if (isFailureRow(row)) throw rowFailure(row)
    const planner = row.type === "PLANNER_RESPONSE" && row.source === "MODEL" && row.status === "DONE"
    // A call of AGY's own tools that was not refused before the next step may have run.
    if (planner && this.#refusing) throw tuiError("the native TUI requested an unapproved tool")
    if (planner) {
      // Every completed planner step carries the tokens of its own model call.
      this.usage.inputTokens += tokens(row, "input_tokens")
      this.usage.outputTokens += tokens(row, "output_tokens")
      this.usage.cacheReadTokens += tokens(row, "cache_read_tokens")
      this.usage.steps++
    }
    if (row.tool_calls?.length) {
      if (!planner || !Array.isArray(row.tool_calls)) throw tuiError("the native TUI requested an unapproved tool")
      let clientCalls = 0
      for (const [index, call] of row.tool_calls.entries()) {
        if (!this.#allowedToolCalls.has(call?.name)) continue
        clientCalls++
        // AGY records each tool result at the following step indexes in call order.
        if (Number.isSafeInteger(row.step_index)) this.#clientToolSteps.set(row.step_index + 1 + index, this.usage.toolCalls + clientCalls)
      }
      this.#refusing += row.tool_calls.length - clientCalls
      // DONE refers to the planner step, not the turn. The MCP request may still be waiting.
      this.#reply = undefined
      if (!clientCalls) return this.#finishIntermediate(row)
      // One preamble belongs to the first call, even when AGY sends several.
      const firstCall = this.usage.toolCalls + 1
      this.usage.toolCalls += clientCalls
      if (firstCall > this.#outputThrough) {
        this.#outputThrough = firstCall
        this.#observer.toolOutput?.(firstCall, this.#remaining(row))
      }
      return
    }
    if (!planner) return
    if (typeof row.content !== "string" || !row.content.trim()) return this.#finishIntermediate(row)
    this.#reply = this.#remaining(row)
  }

  // A planner can finish without ending this response, e.g. a refused local tool.
  #finishIntermediate(row) {
    if (!this.#active || this.#active.index !== row.step_index) return
    const tail = this.#remaining(row)
    for (const key of ["thinking", "text"]) if (tail[key]) this.#observer.delta?.(key, tail[key])
  }

  // The completed reply with the token totals of every step in the turn.
  result() {
    if (this.#carry || !this.#reply) return undefined
    const { inputTokens, outputTokens, cacheReadTokens } = this.usage
    return { ...this.#reply, inputTokens, outputTokens, cacheReadTokens }
  }
}
