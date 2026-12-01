import { digest, stableJSON } from "./bridge-util.mjs"
import {
  SERVER_TOOL_RESULT_BLOCK_TYPES,
  isUserTask,
  lastAssistantCalls,
  parseSearchResultText,
  parseUserDocumentText,
  parseUserImage,
  renderServerAssistantBlock,
  stripMagpiePlaceholderNotice,
  toolResult,
} from "./request-normalize.mjs"

// Clear tool_use.input values so a later history comparison can ignore
// client-canonicalized arguments after raw tool_use ids and names match.
export function stripToolUseInputs(messages) {
  if (!Array.isArray(messages)) return messages
  return messages.map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((block) => block?.type === "tool_use"
        ? { type: "tool_use", id: block.id, name: block.name, input: {} }
        : block)
      : message.content,
  }))
}

function stripBillingHeader(text) {
  let s = String(text ?? "")
  s = s.replace(/^[ \t]*x-anthropic-billing-header:[^\n]*\n?/gmi, "")
  s = s.replace(/^[ \t]*cch=[0-9a-fA-F]+;?[ \t]*\n?/gmi, "")
  return s
}

const ISO_DATE = String.raw`20\d{2}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?`
const LOCALE_DATE = String.raw`(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}(?:\s+\d{2}:\d{2}(?::\d{2})?)?`
const CLOCK_VALUE = String.raw`(?:${ISO_DATE}|${LOCALE_DATE}|\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AaPp][Mm])?)`
const AGENT_CLOCK_LINE_RE = new RegExp(
  String.raw`^(?:#{1,6}\s*)?(?:(?:(?:current\s+)?(?:date|time|datetime|today|now)|today(?:'s)?\s+date|(?:the\s+)?current\s+(?:date|time|datetime))\s*[:：]\s*${CLOCK_VALUE}|(?:(?:the\s+)?current\s+(?:date|time|datetime)|today(?:'s)?\s+date)\s+is\s+${CLOCK_VALUE})\s*\.?$`,
  "i",
)

const LOCAL_CLOCK_LINE_RE = new RegExp(String.raw`^The current local time is:\s*${ISO_DATE}\.?$`, "i")

function isAgentClockLine(line) {
  const text = String(line ?? "").trim()
  return AGENT_CLOCK_LINE_RE.test(text) || LOCAL_CLOCK_LINE_RE.test(text)
}

function stripAgentClockLines(text) {
  const s = String(text ?? "")
  if (!s) return s
  return s.split(/(\n)/).map((part) => (part === "\n" || !isAgentClockLine(part) ? part : "")).join("")
}

// System prompt and session instructions: billing headers plus known agent
// clock lines. User text is never passed through this helper.
function stripVolatileSystem(text) {
  return stripAgentClockLines(stripBillingHeader(text))
}

// inline: the opening system text arrived as messages; hoisted: in the system field.
function compactIdentity(text) {
  return String(text ?? "").replace(/\s+/g, "")
}

function instructionsIdentity(text) {
  return compactIdentity(stripVolatileSystem(text))
}

export function sameInstructions(a, b) {
  return instructionsIdentity(a) === instructionsIdentity(b)
}

function asciiLower(s) {
  return String(s ?? "").replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32))
}

function replaceClosedSystemReminders(text, replacer) {
  const s = String(text ?? "")
  if (!s) return s
  const open = "<system-reminder"
  const close = "</system-reminder>"
  const lower = asciiLower(s)
  let out = ""
  let i = 0
  while (i < s.length) {
    const start = lower.indexOf(open, i)
    if (start === -1) {
      out += s.slice(i)
      break
    }
    const afterName = start + open.length
    if (afterName < s.length && /[A-Za-z0-9_]/.test(s[afterName])) {
      out += s.slice(i, afterName)
      i = afterName
      continue
    }
    const gt = s.indexOf(">", afterName)
    if (gt === -1) {
      out += s.slice(i)
      break
    }
    const closeAt = lower.indexOf(close, gt + 1)
    if (closeAt === -1) {
      // No closer after this tag means none exists later either; keep the rest
      // verbatim so later openers do not rescan the same suffix.
      out += s.slice(i)
      break
    }
    const end = closeAt + close.length
    out += s.slice(i, start) + replacer(s.slice(start, end))
    i = end
  }
  return out
}

function stripVolatileOpening(text) {
  return replaceClosedSystemReminders(stripBillingHeader(text), (block) => stripAgentClockLines(block))
}

export function historyKey(messages) {
  const rows = []
  const ids = new Map()
  for (const message of messages) {
    const blocks = Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content ?? "" }]
    for (const block of blocks) {
      if (!block) continue
      if (block.type === "thinking" || block.type === "redacted_thinking" ||
        block.type === "tool_addition" || block.type === "tool_removal") continue
      let value
      if (typeof block === "string" || block.type === "text") {
        value = { type: "text", text: stripVolatileOpening(stripMagpiePlaceholderNotice(typeof block === "string" ? block : block.text || "")) }
      } else if (block.type === "document") {
        value = { type: "text", text: parseUserDocumentText(block) }
      } else if (block.type === "search_result") {
        value = { type: "text", text: parseSearchResultText(block) }
      } else if (block.type === "image") {
        const image = parseUserImage(block)
        value = { type: "image", mimeType: image.mimeType, sha256: digest(image.data) }
      } else if (block.type === "tool_use") {
        const ordinal = ids.size + 1
        ids.set(block.id, ordinal)
        value = { type: "tool_use", id: ordinal, name: block.name, input: block.input ?? {} }
      } else if (block.type === "tool_result") {
        const result = toolResult(block)
        // An image a tool returned is keyed by its hash, as a user's image
        // is, not copied whole into the key on every round-trip (plugins#1137).
        const content = result.content.map((part) => part.type === "image"
          ? { type: "image", mimeType: part.mimeType, sha256: digest(part.data) }
          : part)
        value = { type: "tool_result", id: ids.get(block.tool_use_id) ?? block.tool_use_id, ...result, content }
      } else if (block.type === "server_tool_use" || block.type === "mcp_tool_use" ||
        block.type === "container_upload" || SERVER_TOOL_RESULT_BLOCK_TYPES.has(block.type)) {
        value = { type: block.type, name: block.name || "", content: renderServerAssistantBlock(block) }
      } else {
        value = block
      }
      let row = rows.at(-1)
      if (!row || row.role !== message.role) {
        row = { role: message.role, content: [] }
        rows.push(row)
      }
      const last = row.content.at(-1)
      if (last?.type === "text" && value.type === "text") last.text += value.text
      else row.content.push(value)
    }
  }
  for (const row of rows) {
    row.content = row.content.filter(block => block.type !== "text" || (block.text = block.text.trim()) !== "")
  }
  return stableJSON(rows.filter(row => row.content.length))
}

// The model is not part of the key: agy switches models inside a live session.
export function requestSessionScope(fetchInput, init) {
  const headers = new Headers(
    init?.headers ?? (fetchInput instanceof Request ? fetchInput.headers : undefined) ?? {},
  )
  const rawSession = headers.get("x-magpie-session")?.trim() || ""
  const session = /^magpie-[0-9a-f]{24}$/.test(rawSession) ? "" : rawSession.slice(0, 128)
  const subagent = (headers.get("x-magpie-subagent")?.trim() || "").slice(0, 64)
  return session || subagent ? `${session}\n${subagent}` : ""
}

// A conversation continues only with the account, scope, instructions,
// selection (model, effort, agent) and working directory it began with,
// after the same messages.
export function conversationKey({ identity, instructions, selection, workDir }, messages) {
  return digest(stableJSON([identity.home ?? null, identity.scope, instructionsIdentity(instructions),
    selection.model, selection.effort ?? null, selection.agent ?? null, workDir ?? null, historyKey(messages)]))
}

// Carry the same call identity through pending handoff and subsequent retries.
export function continuationIds(scope, trailing, blocks) {
  if (blocks.length) return blocks.map(block => block.tool_use_id)
  if (!scope) return []
  const calls = lastAssistantCalls(trailing.history)
  if (calls.length !== 1 || typeof calls[0].id !== "string" || !calls[0].id) return []
  return trailing.messages.some(isUserTask) ? [calls[0].id] : []
}

// Abandoned tool calls belong to the native turn that exposed their exact IDs.
// The ordinary history digest deliberately normalizes those IDs.
export function recoveryKey(context, messages, callIds = []) {
  return digest(stableJSON([conversationKey(context, messages), callIds]))
}

export function pendingRecoveryKey(context, history, callIds) {
  let split = history.length
  while (split && history[split - 1].role === "assistant") split--
  return recoveryKey(context, [...history.slice(0, split), ...stripToolUseInputs(history.slice(split))], callIds)
}
