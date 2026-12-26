import { createHmac, randomBytes } from "node:crypto"

// AGY's transcript has no upstream thinking signature.
const THINKING_KEY = randomBytes(32)
const headers = { "X-Magpie-Agy-Mode": "tui" }
const encoder = new TextEncoder()

// One HTTP response, not the lifetime of the native turn. The same accumulated
// blocks go to the client and into the continuation key, including tool preambles.
export class TuiReply {
  #controller
  #open
  #cancel
  #thinking
  #stream
  #message
  ready = Promise.withResolvers()

  constructor(body, thinking, cancel) {
    this.#stream = body.stream !== false
    this.#thinking = thinking && body.thinking?.type !== "disabled"
    this.#cancel = cancel
    this.#message = { id: `msg_agy_${randomBytes(12).toString("hex")}`, type: "message", role: "assistant",
      model: body.model, content: [], stop_reason: null, stop_sequence: null }
  }

  #send(type, data = {}) {
    if (!this.#controller) return
    this.#controller.enqueue(encoder.encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`))
  }

  #start(usage = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }) {
    if (!this.#stream || this.#controller) return
    const stream = new ReadableStream({
      start: controller => { this.#controller = controller },
      cancel: () => { this.cancelled = true; this.#cancel() },
    })
    this.#send("message_start", { message: { ...this.#message, usage: { ...usage, output_tokens: 0 } } })
    this.ready.resolve(new Response(stream, {
      headers: { ...headers, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
    }))
  }

  #closeBlock() {
    if (!this.#open) return
    const index = this.#message.content.length - 1
    if (this.#open.type === "thinking") {
      const signature = "agyb1." + createHmac("sha256", THINKING_KEY)
        .update(this.#message.id + "\n" + this.#open.thinking).digest("base64url")
      this.#open.signature = signature
      this.#send("content_block_delta", { index, delta: { type: "signature_delta", signature } })
    }
    this.#send("content_block_stop", { index })
    this.#open = undefined
  }

  append(type, value) {
    if (this.cancelled || !value || type === "thinking" && !this.#thinking) return false
    this.#start()
    const { content } = this.#message
    if (this.#open?.type !== type) {
      this.#closeBlock()
      this.#open = type === "thinking" ? { type, thinking: "", signature: "" } : { type, text: "" }
      this.#send("content_block_start", { index: content.length, content_block: this.#open })
      content.push(this.#open)
    }
    this.#open[type] += value
    this.#send("content_block_delta", { index: content.length - 1, delta: { type: `${type}_delta`, [type]: value } })
    return true
  }

  complete(output, tool, steps) {
    const usage = { input_tokens: steps.inputTokens, output_tokens: steps.outputTokens,
      cache_read_input_tokens: steps.cacheReadTokens, cache_creation_input_tokens: 0 }
    this.#start(usage)
    this.append("thinking", output?.thinking)
    this.append("text", output?.text)
    this.#closeBlock()
    const { content } = this.#message
    if (tool) {
      const index = content.length
      content.push(tool)
      this.#send("content_block_start", { index, content_block: { ...tool, input: {} } })
      this.#send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } })
      this.#send("content_block_stop", { index })
    }
    this.#message.usage = usage
    this.#message.stop_reason = tool ? "tool_use" : "end_turn"
    return content
  }

  finish() {
    if (this.cancelled) return
    if (!this.#stream) return this.ready.resolve(Response.json(this.#message, { headers }))
    const { stop_reason, stop_sequence, usage } = this.#message
    this.#send("message_delta", { delta: { stop_reason, stop_sequence }, usage })
    this.#send("message_stop")
    this.#controller.close()
  }

  fail(error) {
    if (this.cancelled) return
    // decision: open only on visible output; not at submission because startup
    // and pre-output failures must retain their HTTP status and retry policy.
    if (!this.#controller) return this.ready.reject(error)
    this.#send("error", { error: { type: "api_error", message: error.message, ...(error.code ? { code: error.code } : {}) } })
    this.#controller.close()
  }
}
