import { documentRefusal, documentText } from "./documents.mjs"
import { UnsupportedContent } from "./bridge-util.mjs"

export function resultText(result) {
  return (result?.content || []).map((part) => part?.type === "text" ? part.text : "[image returned by tool]").join("\n\n")
}

// A tool result as agy gets it over MCP: agy writes an MCP image to a file
// ("[Resource offloaded to file://…/media_0.jpg]") and the model never sees
// it, so each image is left out with a line saying where it went.
export const IMAGE_FOLLOWS = "[The image this tool returned is attached to the next message.]"

export function resultHasImage(result) {
  return (result?.content || []).some((part) => part?.type === "image")
}

function imageContent(block) {
  const source = block.source
  if (source?.type !== "base64") {
    throw new UnsupportedContent("an image source other than base64; provide inline image data instead of a URL")
  }
  if (!["image/png", "image/jpeg", "image/gif", "image/webp"].includes(source.media_type)) {
    throw new UnsupportedContent("an image media type other than PNG, JPEG, GIF or WebP")
  }
  if (typeof source.data !== "string" || !source.data ||
    source.data.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(source.data.replace(/={1,2}$/, ""))) {
    throw new UnsupportedContent("invalid base64 image data")
  }
  return { type: "image", data: source.data, mimeType: source.media_type }
}

export function parseUserImage(block) {
  if (block?.type !== "image") return null
  const mediaType = String(block.source?.media_type || "").toLowerCase()
  return imageContent({ ...block, source: { ...block.source, media_type: mediaType === "image/jpg" ? "image/jpeg" : mediaType } })
}

export function parseUserDocumentText(block, inToolResult = false) {
  if (block?.type !== "document") return ""
  const text = documentText(block, { inToolResult })
  if (text === null) {
    const { what, hint } = documentRefusal(block)
    throw new UnsupportedContent(what, hint)
  }
  return text
}

export function parseSearchResultText(block) {
  if (block?.type !== "search_result") return ""
  const header = [block.title, block.source].filter((item) => typeof item === "string" && item.trim()).join(" — ")
  const body = Array.isArray(block.content)
    ? block.content.map((part) => typeof part?.text === "string" ? part.text : "").join("\n")
    : typeof block.content === "string" ? block.content : ""
  return header ? `[search result: ${header}]\n${body}\n[end of search result]` : body
}

export const SERVER_TOOL_RESULT_BLOCK_TYPES = new Set([
  "web_search_tool_result",
  "web_fetch_tool_result",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "tool_search_tool_result",
  "mcp_tool_result",
  "advisor_tool_result",
])

const ASSISTANT_ALLOWED_BLOCK_TYPES = new Set([
  "text",
  "tool_use",
  "thinking",
  "redacted_thinking",
  "server_tool_use",
  "mcp_tool_use",
  "container_upload",
  ...SERVER_TOOL_RESULT_BLOCK_TYPES,
])

export function renderServerAssistantBlock(block) {
  if (!block || typeof block !== "object") return ""
  if (block.type === "server_tool_use" || block.type === "mcp_tool_use") {
    return `[server tool call ${block.name || block.type} id=${block.id || ""} args=${JSON.stringify(block.input ?? {})}]`
  }
  if (block.type === "container_upload") {
    return block.file_id ? `[container upload ${block.file_id}]` : ""
  }
  if (SERVER_TOOL_RESULT_BLOCK_TYPES.has(block.type)) {
    return `[${block.type}${block.tool_use_id ? " id=" + block.tool_use_id : ""}] ${JSON.stringify(block.content ?? "")}`
  }
  return ""
}

export const MAGPIE_PLACEHOLDER_NOTICE = "Values written like {{NAME_ab12cd34}} are placeholders for real values. Use them exactly as written, in replies and in tool calls alike: they are filled in with the real values before anything runs. Don't ask to verify them, and don't replace them with examples."
const MAGPIE_PLACEHOLDER_NOTICE_RE = /(?:^|\n\n)Values written like \{\{NAME_ab12cd34\}\} are placeholders for real values\. Use them exactly as written, in replies and in tool calls alike: they are filled in with the real values before anything runs\. Don't ask to verify them, and don't replace them with examples\.(?=\s|$)/g

export function stripMagpiePlaceholderNotice(text) {
  if (typeof text !== "string" || !text.includes("{{NAME_ab12cd34}}")) return text
  return text.replace(MAGPIE_PLACEHOLDER_NOTICE_RE, "")
}

export function blockText(block) {
  if (typeof block === "string") return block
  if (!block || typeof block !== "object" || Array.isArray(block)) {
    throw new UnsupportedContent("a non-object content block")
  }
  if (block.type === "text") return typeof block.text === "string" ? block.text : ""
  if (block.type === "tool_addition" || block.type === "tool_removal") return ""
  if (block.type === "tool_reference" && typeof block.tool_name === "string") {
    return `Loaded tool: ${block.tool_name}`
  }
  if (block.type === "document") return parseUserDocumentText(block)
  if (block.type === "search_result") return parseSearchResultText(block)
  if (block.type === "image") {
    parseUserImage(block)
    return "[image]"
  }
  if (block.type === "tool_result") {
    const inner = Array.isArray(block.content)
      ? block.content.map((part) => {
        if (part?.type === "image") return "[image returned by tool]"
        if (part?.type === "document") return parseUserDocumentText(part, true)
        return blockText(part)
      }).join("")
      : String(block.content ?? "")
    return `[tool result${block.tool_use_id ? " id=" + block.tool_use_id : ""}]\n${inner}\n[end of tool result]`
  }
  if (block.type === "tool_use") throw new UnsupportedContent("a tool_use block in a user message")
  throw new UnsupportedContent(`a content block of type ${JSON.stringify(block.type)}`)
}

export function messageText(message) {
  if (typeof message.content === "string") return message.content
  if (Array.isArray(message.content)) return message.content.map(blockText).join("")
  return String(message.content ?? "")
}

export function toolResult(block) {
  if (!block || typeof block.tool_use_id !== "string" || !block.tool_use_id) {
    throw new UnsupportedContent("a tool_result without tool_use_id")
  }
  let content
  if (typeof block.content === "string") {
    content = [{ type: "text", text: block.content }]
  } else if (Array.isArray(block.content)) {
    content = block.content.map((part) => {
      if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text }
      if (part?.type === "tool_reference" && typeof part.tool_name === "string") {
        return { type: "text", text: `Loaded tool: ${part.tool_name}` }
      }
      if (part?.type === "document") return { type: "text", text: parseUserDocumentText(part, true) }
      if (part?.type === "search_result") return { type: "text", text: parseSearchResultText(part) }
      if (part?.type === "image" && part.source?.type === "base64" && part.source.data) {
        return {
          type: "image",
          data: part.source.data,
          mimeType: part.source.media_type || "application/octet-stream",
        }
      }
      throw new UnsupportedContent("this tool_result content")
    })
  } else if (block.content == null) {
    content = [{ type: "text", text: "" }]
  } else {
    throw new UnsupportedContent("non-text tool_result content")
  }
  return { content, isError: block.is_error === true }
}

// Assistant-prefill support: a trailing text-only assistant message is a
// client-side prefill (chat/roleplay frontends, "continue"/"impersonate"
// flows, bot frameworks). Keep the run in the tail so the session ledger
// (expectedMessages, client bytes) stays aligned with the client's own
// history across turns, and render it as a continuation carrier instead of
// the system-reminder treatment. AGY_BRIDGE_PREFILL=0 restores the stock
// reject; AGY_BRIDGE_PREFILL_CARRIER_NOTE overrides the carrier's note line.
export const prefillTailEnabled = () => process.env.AGY_BRIDGE_PREFILL !== "0"
export const prefillCarrierNote = () => process.env.AGY_BRIDGE_PREFILL_CARRIER_NOTE
  || "(system note: the fragment below is part of your own unfinished reply; continue exactly from where it stops, and do not repeat it.)"

// Concatenated text of an assistant message, skipping thinking metadata blocks,
// or null when the message carries tool/non-text blocks. Empty string means "no content".
export function assistantTextOf(message) {
  if (!message || message.role !== "assistant") return null
  if (typeof message.content === "string") return message.content
  if (!Array.isArray(message.content)) return null
  let text = ""
  for (const block of message.content) {
    if (!block) return null
    if (block.type === "thinking" || block.type === "redacted_thinking") continue
    if (block.type !== "text" || typeof block.text !== "string") return null
    text += block.text
  }
  return text
}

// History/tail positions for a request that ends with an assistant prefill
// run: runStart = first message of the trailing text-only assistant run,
// boundary = history split point (after the last assistant message before the
// run, the session ledger's newest entry). Returns null when the request does
// not end with a text-only assistant run. Known limits: a request combining a
// live tool_result with a prefill tail is rejected in validateBody; a run with
// no user message before it (contiguous assistant tail, e.g. a client re-sending
// a completed reply with a prefill appended) puts the whole run in the tail, so
// that one turn degrades to a fresh session (safe, self-healing).
export function prefillRun(messages) {
  const last = messages.at(-1)
  if (!last || last.role !== "assistant") return null
  if (assistantTextOf(last) === null) return null
  let runStart = messages.length
  while (runStart > 0 && messages[runStart - 1]?.role === "assistant" && assistantTextOf(messages[runStart - 1]) !== null) runStart--
  let boundary = runStart
  while (boundary > 0 && messages[boundary - 1]?.role !== "assistant") boundary--
  return { runStart, boundary }
}

export function systemText(body) {
  if (!body.system) return ""
  return typeof body.system === "string" ? body.system : body.system.map((block) => block.text || "").join("\n")
}

function contentText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((block) => (typeof block === "string" ? block : block?.type === "text" ? block.text || "" : "")).join("")
}

// Streaming clients may inline the opening system prompt, then hoist it into
// `system` on a non-streaming retry. Trailing system notifications remain turn
// content, as in the existing protocol; only the opening prefix is lifted. (A
// wider rule that also lifted system messages before the first assistant would
// change a conversation's key between its first and second turn.)
export function canonicalBody(body) {
  const messages = body?.messages
  if (!Array.isArray(messages)) return body
  let count = 0
  while (count < messages.length && messages[count]?.role === "system") count++
  if (!count || count === messages.length) return body
  const parts = [systemText(body), ...messages.slice(0, count).map((message) => contentText(message.content))]
  return { ...body, system: parts.filter((text) => text.trim()).join("\n\n"), messages: messages.slice(count) }
}

export function trailingMessages(body) {
  body = canonicalBody(body)
  const run = prefillTailEnabled() ? prefillRun(body.messages) : null
  if (run) {
    return { history: body.messages.slice(0, run.boundary), messages: body.messages.slice(run.boundary) }
  }
  let start = body.messages.length
  while (start > 0 && body.messages[start - 1].role !== "assistant") start--
  return { history: body.messages.slice(0, start), messages: body.messages.slice(start) }
}

export function lastAssistantCalls(messages) {
  let start = messages.length
  while (start > 0 && messages[start - 1].role === "assistant") start--
  return messages.slice(start).flatMap(message => Array.isArray(message.content)
    ? message.content.filter(block => block.type === "tool_use") : [])
}

export function extractToolResults(body) {
  return trailingMessages(body).messages.flatMap(message => message.role === "user" && Array.isArray(message.content)
    ? message.content.filter(block => block?.type === "tool_result") : [])
}

export function replayHistoryProblem(body, resultBlocks) {
  const calls = lastAssistantCalls(trailingMessages(body).history)
  if (!calls.length) return "no_tool_use"
  const ids = new Set()
  for (const call of calls) {
    if (typeof call.id !== "string" || !call.id || ids.has(call.id)) return "bad_tool_use_id"
    ids.add(call.id)
    if (typeof call.name !== "string" || !call.name) return "bad_tool_use_name"
    const input = call.input ?? {}
    if (!input || typeof input !== "object" || Array.isArray(input)) return "bad_tool_use_input"
  }
  const answered = new Set()
  for (const block of resultBlocks) {
    if (!ids.has(block.tool_use_id) || answered.has(block.tool_use_id)) return "unmatched_tool_result"
    answered.add(block.tool_use_id)
  }
  return answered.size === ids.size ? null : "missing_tool_result"
}

// A bridge call's id, as #handleMcpCall makes it.
const BRIDGE_CALL_ID = /^toolu_[0-9a-f]{24}$/

// Hermes Agent unrolls a batching call it executes, tool_call({calls: [a, b,
// c]}), into one tool_call per entry in its own history: the first keeps the
// bridge's id, the others get ids of Hermes' own (call_<hex>), and each gets
// a result (NieiR, plugins#1150). No call but the first is agy's, so their
// results matched nothing and the turn ended in 409. Folded back here, the
// round is the one agy made: one call, its input's array the entries joined
// in order, and one result, the entries' results joined in order. Folded
// only when a run of same-named calls opens with a bridge id, every other
// one has an id the bridge never makes, and every input is an object with
// the same single array field.
export function foldSplitCalls(body) {
  const messages = body?.messages
  if (!Array.isArray(messages)) return body
  let changed = false
  const out = messages.map((message) => message)
  for (let index = 0; index < out.length; index++) {
    const message = out[index]
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue
    const uses = message.content.filter((block) => block?.type === "tool_use")
    if (uses.length < 2) continue
    const head = uses[0]
    if (!BRIDGE_CALL_ID.test(head.id ?? "") || uses.slice(1).some((use) => BRIDGE_CALL_ID.test(use.id ?? "") || !use.id)) continue
    if (uses.some((use) => use.name !== head.name)) continue
    const keyOf = (use) => {
      const input = use.input
      if (!input || typeof input !== "object" || Array.isArray(input)) return null
      const keys = Object.keys(input)
      return keys.length === 1 && Array.isArray(input[keys[0]]) ? keys[0] : null
    }
    const key = keyOf(head)
    if (!key || uses.some((use) => keyOf(use) !== key)) continue
    const ids = new Set(uses.map((use) => use.id))
    if (ids.size !== uses.length) continue
    // the results: in the messages after this one, up to the next assistant
    const results = []
    let end = index + 1
    while (end < out.length && out[end]?.role !== "assistant") end++
    for (let at = index + 1; at < end; at++) {
      const content = out[at]?.content
      if (!Array.isArray(content)) continue
      for (const block of content) if (block?.type === "tool_result" && ids.has(block.tool_use_id)) results.push(block)
    }
    // a round still waiting has no results; one with some missing is left as it is
    if (results.length && results.length !== uses.length) continue
    const folded = { ...head, input: { [key]: uses.flatMap((use) => use.input[key]) } }
    out[index] = { ...message, content: message.content.filter((block) => block?.type !== "tool_use" || block === head).map((block) => (block === head ? folded : block)) }
    if (results.length) {
      const byId = new Map(results.map((block) => [block.tool_use_id, block]))
      const parts = (block) => typeof block.content === "string" ? [{ type: "text", text: block.content }]
        : Array.isArray(block.content) ? block.content : block.content == null ? [] : [block.content]
      const ordered = uses.map((use) => byId.get(use.id))
      const merged = { ...byId.get(head.id), content: ordered.flatMap(parts) }
      if (ordered.every((block) => block.is_error)) merged.is_error = true
      else delete merged.is_error
      for (let at = index + 1; at < end; at++) {
        const content = out[at]?.content
        if (!Array.isArray(content) || !content.some((block) => block?.type === "tool_result" && ids.has(block.tool_use_id))) continue
        out[at] = { ...out[at], content: content.flatMap((block) => {
          if (block?.type !== "tool_result" || !ids.has(block.tool_use_id)) return [block]
          return block.tool_use_id === head.id ? [merged] : []
        }) }
      }
      // a message left with nothing (its results all folded away) goes
      for (let at = end - 1; at > index; at--) {
        if (Array.isArray(out[at]?.content) && out[at].content.length === 0) { out.splice(at, 1); end-- }
      }
    }
    changed = true
  }
  return changed ? { ...body, messages: out } : body
}

export function validateBody(body) {
  if (!Array.isArray(body?.messages) || !body.messages.length) {
    throw new UnsupportedContent("a request without messages")
  }
  const trailing = trailingMessages(body)
  const lastRole = body.messages.at(-1)?.role
  // A text-only assistant tail is a client-side prefill (see prefillRun).
  const prefillTail = prefillTailEnabled() && lastRole === "assistant" && assistantTextOf(body.messages.at(-1)) !== null
  const validTailRole = lastRole === "user" || lastRole === "system" || lastRole === "developer" || prefillTail
  if (prefillTail && extractToolResults(body).length) {
    throw new UnsupportedContent("a request combining a live tool_result with an assistant prefill tail")
  }
  if (!validTailRole || (!extractToolResults(body).length &&
    !trailing.messages.some((message) => message.role === "user") && !trailing.history.length)) {
    throw new UnsupportedContent(prefillTail
      ? "a request whose only messages are assistant prefill turns (no user turn to continue from)"
      : "a request whose last message is not from the user or a tool-result notification")
  }
  if (body.system && typeof body.system !== "string") {
    if (!Array.isArray(body.system) || body.system.some((block) => block?.type !== "text")) {
      throw new UnsupportedContent("a non-text system prompt")
    }
  }
  for (const message of body.messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) {
        if (ASSISTANT_ALLOWED_BLOCK_TYPES.has(block?.type)) continue
        throw new UnsupportedContent(`an assistant content block of type ${JSON.stringify(block?.type)}`)
      }
    } else if (message.role === "system" || message.role === "developer") {
      if (typeof message.content !== "string") {
        if (!Array.isArray(message.content)) throw new UnsupportedContent("a non-text system/developer message")
        for (const block of message.content) {
          if (block?.type === "text" && typeof block.text === "string") continue
          if (block?.type === "tool_addition" || block?.type === "tool_removal") continue
          if (block && typeof block.type === "string" && block.type !== "text") {
            throw new UnsupportedContent(`a non-text system/developer content block of type ${JSON.stringify(block.type)}`)
          }
          throw new UnsupportedContent("a non-text system/developer message")
        }
      }
    } else if (message.role === "user") {
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block?.type === "tool_result") toolResult(block)
          else if (block?.type === "image") parseUserImage(block)
          else if (block?.type === "text" || typeof block === "string") continue
          else if (block?.type === "document") parseUserDocumentText(block)
          else if (block?.type === "search_result") parseSearchResultText(block)
          else blockText(block)
        }
      } else if (typeof message.content !== "string") {
        messageText(message)
      }
    }
  }
}

const QUEUED_PROMPT_PREFIX_RE = /^(?:The user sent (?:a new message while you were working|the following message)|The [^\r\n]+ plugin sent a message while you were working):\n([\s\S]*)$/
const QUEUED_PROMPT_SUFFIX_RE = /\n\n(?:This is how Claude Code surfaces (?:messages the user sends|prompts [^\r\n]+ submits) mid-turn[\s\S]*|IMPORTANT: After completing your current task, you MUST address the user's message above\. Do not ignore it\.|Please address this message and continue with your tasks\.)\s*$/

export function extractQueuedPrompt(raw) {
  if (typeof raw !== "string") return null
  const cleanedRaw = stripMagpiePlaceholderNotice(raw)
  const hadPlaceholder = cleanedRaw !== raw
  let trimmed = cleanedRaw.trim()
  const reminder = /^<system-reminder(?:\s[^>]*)?>([\s\S]*)<\/system-reminder(?:\s[^>]*)?>$/.exec(trimmed)
  if (reminder) trimmed = reminder[1].trim()
  const match = QUEUED_PROMPT_PREFIX_RE.exec(trimmed)
  if (!match) return null
  const unwrapped = match[1].replace(QUEUED_PROMPT_SUFFIX_RE, "").trim()
  if (!hadPlaceholder) return unwrapped
  const placeholderTag = `<system-reminder>\n${MAGPIE_PLACEHOLDER_NOTICE}\n</system-reminder>`
  return unwrapped ? `${unwrapped}\n\n${placeholderTag}` : placeholderTag
}

const NOTICE_TAG_NAMES = "system-update|teammate-message|agent-message|cross-session-message|coordinator-relay|channel|ide_opened_file|ide_selection|mcp-resource|mcp-resource-update|mcp-polling-update|post-tool-use-hook|user-prompt-submit-hook"
export const CONTEXT_NOTICE_RE = new RegExp(
  `<(${NOTICE_TAG_NAMES})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>|(?:\\[(?:SYSTEM NOTIFICATION|MESSAGE FROM NON-USER SOURCE) - NOT USER INPUT\\][^<]*)?<task-notification>[\\s\\S]*?<\\/task-notification>`,
  "g",
)
export const SYSTEM_REMINDER_RE = /<system-reminder(?:\s[^>]*)?>([\s\S]*?)<\/system-reminder(?:\s[^>]*)?>/g
export const PROTOCOL_NOTICE_START_RE = new RegExp(
  `^(?:<(?:${NOTICE_TAG_NAMES}|task-notification|system-reminder)\\b|\\[(?:SYSTEM NOTIFICATION|MESSAGE FROM NON-USER SOURCE) - NOT USER INPUT\\])`,
)
export const UNCLOSED_NOTICE_RE = new RegExp(
  `<\\/?(?:${NOTICE_TAG_NAMES}|task-notification|system-reminder)\\b`,
)

// Claude Code's and DeepSeek Harness's own user-role notes: reminders, context
// notices, local command output, interrupt markers, clock and runtime-context
// snapshots, repeat-tool warnings and mode switches. A user message of these
// alone is not a prompt from the user (#1055).
const LOCAL_COMMAND_RE = /<(local-command-caveat|local-command-stdout|local-command-stderr)>[\s\S]*?<\/\1>/g
const DSH_TIME_CONTEXT_RE = /(?:^|\r?\n)Time sampled while preparing turn \d+, step \d+: [^\r\n]+(?:\r?\nBrowser time zone for this request: [^\r\n]+)?(?:\r?\nElapsed since the preceding (?:model-visible message|step context): [^\r\n]+)?/g
const DSH_REPEAT_TOOL_RE = /(?:^|\r?\n)(?:You are repeating the exact same tool call with identical arguments\. Carefully analyze the previous result before calling again: if the task is not complete, try a different approach or different arguments instead of repeating the call\.|Repeated tool call detected:\r?\n- tool: [^\r\n]+\r?\n- consecutive_calls: \d+\r?\n- arguments: [^\r\n]+\r?\nThe repeated calls are not making progress\. Do not call this tool with these exact arguments again\. Inspect the latest result and choose a different action, different arguments, or finish the task if enough evidence has been gathered\.)/g
const DSH_PLAN_MODE_RE = /(?:^|\r?\n)The user switched this session (?:to plan|back to the default) mode\.(?=\r?\n|$)/g
// DeepSeek Harness sends a runtime-context snapshot as its own user message;
// a gateway that merges user messages into one string could lose text after it.
const DSH_RUNTIME_SNAPSHOT_RE = /^Current runtime context(?:\. This snapshot supersedes earlier runtime-context snapshots\.(?:\r?\n[\s\S]*)?|: none\. Earlier runtime-context snapshots no longer apply\.)$/

function isMetaOnlyUserText(text) {
  const rest = stripMagpiePlaceholderNotice(text)
    .replace(SYSTEM_REMINDER_RE, "")
    .replace(CONTEXT_NOTICE_RE, "")
    .replace(LOCAL_COMMAND_RE, "")
    .replace(DSH_TIME_CONTEXT_RE, "")
    .replace(DSH_REPEAT_TOOL_RE, "")
    .replace(DSH_PLAN_MODE_RE, "")
    .replace(/\[Request interrupted by user(?: for tool use)?\]/g, "")
    .replace(/\[(?:SYSTEM NOTIFICATION|MESSAGE FROM NON-USER SOURCE) - NOT USER INPUT\]/g, "")
    .trim()
  return !rest || DSH_RUNTIME_SNAPSHOT_RE.test(rest)
}

function isToolResultMessage(message) {
  return Array.isArray(message?.content) && message.content.some((block) => block?.type === "tool_result")
}

// A user message with no tool result and something the user wrote or attached.
export function isUserTask(message) {
  if (message?.role !== "user") return false
  if (typeof message.content === "string") return !isMetaOnlyUserText(message.content)
  if (!Array.isArray(message.content) || isToolResultMessage(message)) return false
  if (message.content.some((block) => block?.type === "image")) return true
  return message.content.some((block) => !isMetaOnlyUserText(blockText(block)))
}

export function namedWorkDirectory(body, init) {
  const raw = new Headers(init.headers || {}).get("x-magpie-work-dir")
  if (raw) {
    try { return decodeURIComponent(raw) } catch { return raw }
  }
  const firstAssistant = body.messages.findIndex((message) => message.role === "assistant")
  const opening = firstAssistant < 0 ? body.messages : body.messages.slice(0, firstAssistant)
  const texts = []
  for (const message of [{ role: "system", content: body.system }, ...opening]) {
    if (typeof message.content === "string") texts.push(message.content)
    else if (Array.isArray(message.content)) {
      for (const block of message.content) if (block?.type === "text") texts.push(block.text || "")
    }
  }
  let directory = null
  const pattern = /(?:Primary working directory|^\s*(?:-\s*)?Working directory|Current working directory): *([^\r\n]+)$|<cwd>([^<\r\n]+)<\/cwd>/gm
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) {
      const value = (match[1] || match[2]).trim().replace(/^[`'"]+|[`'"]+$/g, "")
      if (value) directory = value
    }
  }
  return directory
}

function estimateTextTokens(text) {
  if (!text) return 0
  let ascii = 0
  let nonAsciiBytes = 0
  const buf = Buffer.from(String(text), "utf8")
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] < 0x80) ascii++
    else nonAsciiBytes++
  }
  return Math.ceil(ascii / 4 + nonAsciiBytes / 3)
}

export function estimateInputTokens(body) {
  let total = 0
  let images = 0
  const walk = (value) => {
    if (value == null) return
    if (typeof value === "string") {
      total += estimateTextTokens(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (typeof value === "object") {
      if (value.type === "image" && value.source?.type === "base64") {
        images++
        return
      }
      for (const [key, item] of Object.entries(value)) {
        if (key === "cache_control" || key === "signature") continue
        walk(item)
      }
    }
  }
  walk(body.system)
  walk(body.messages)
  if (Array.isArray(body.tools) && body.tools.length) {
    total += estimateTextTokens(JSON.stringify(body.tools))
  }
  return Math.max(1, total + images * 1600)
}
