import { outgoing } from "./cloak.mjs"
import { positiveTimeout } from "./bridge-util.mjs"
import {
  assistantTextOf,
  blockText,
  extractQueuedPrompt,
  messageText,
  parseUserImage,
  prefillCarrierNote,
  prefillRun,
  prefillTailEnabled,
  renderServerAssistantBlock,
  systemText,
  toolResult,
  trailingMessages,
} from "./request-normalize.mjs"

export function toPromptParts(content) {
  if (!content) return []
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : []
  if (!Array.isArray(content)) return [{ type: "text", text: String(content) }]
  const out = []
  for (const part of content) {
    if (!part) continue
    if (part.type === "text") {
      if (!part.text) continue
      if (out.at(-1)?.type === "text") out.at(-1).text += part.text
      else out.push({ type: "text", text: part.text })
    } else if (part.type === "image" && part.data) {
      out.push({ type: "image", data: part.data, mimeType: part.mimeType || "image/png" })
    }
  }
  return out
}

export function mergePromptParts(first, second) {
  const a = toPromptParts(first)
  const b = toPromptParts(second)
  if (!a.length) return b
  if (!b.length) return a
  return toPromptParts([...a, { type: "text", text: "\n\n" }, ...b])
}

// Keep text adjacent to its images, including when an old conversation has to
// be replayed. Never interpolate image bytes into the text seen by the model.
function appendPrompt(out, content) {
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content
  for (const block of blocks) {
    const last = out.at(-1)
    if (last?.type === "text" && block.type === "text") last.text += block.text
    else out.push({ ...block })
  }
}

function renderAssistantTurn(message) {
  const parts = []
  const blocks = Array.isArray(message.content)
    ? message.content
    : [{ type: "text", text: String(message.content ?? "") }]
  for (const block of blocks) {
    if (block.type === "text") parts.push(block.text || "")
    else if (block.type === "tool_use") {
      parts.push(`[tool call ${block.name} id=${block.id || ""} args=${JSON.stringify(block.input ?? {})}]`)
    } else {
      const rendered = renderServerAssistantBlock(block)
      if (rendered) parts.push(rendered)
    }
  }
  return parts.join("\n")
}

export function outputFormatReminder(body) {
  const format = body?.output_config?.format || body?.response_format
  if (!format || typeof format !== "object") return []
  if (format.type === "json_schema") {
    const schema = format.schema ?? format.json_schema?.schema
    if (schema && typeof schema === "object") {
      return [{
        type: "text",
        text: `<system-reminder>\nStructured output requirement: Respond ONLY with a single valid JSON value (no Markdown code fences, no backticks, and no explanatory prose before or after) conforming strictly to this JSON Schema:\n${JSON.stringify(schema)}\n</system-reminder>`,
      }]
    }
  }
  if (format.type === "json_object") {
    return [{
      type: "text",
      text: "<system-reminder>\nStructured output requirement: Respond ONLY with a single valid JSON object (no Markdown code fences, no backticks, and no explanatory prose before or after).\n</system-reminder>",
    }]
  }
  return []
}

function workDirNote(callerWorkDir) {
  return `The caller's working directory is ${JSON.stringify(callerWorkDir)}. The environment the caller describes (working directory, platform, OS, shell, git status) is where every tool runs. The bridge's temporary workspace only holds its agent configuration; use the caller's environment for tool paths and commands.`
}

function renderPrefillCarrierParts(message) {
  const body = (assistantTextOf(message) || "").trim()
  if (!body) return []
  return [{ type: "text", text: `${prefillCarrierNote()}\n${body}` }]
}

function renderTurnMessage(message) {
  if (message.role === "user") {
    if (typeof message.content === "string") {
      const queued = extractQueuedPrompt(message.content)
      return queued !== null ? queued : message.content
    }
    if (Array.isArray(message.content)) {
      const out = []
      let afterToolResult = false
      for (const block of message.content) {
        if (block?.type === "tool_result") {
          out.push(blockText(block))
          afterToolResult = true
          continue
        }
        const raw = blockText(block)
        const queued = block?.type === "text" ? extractQueuedPrompt(raw) : null
        const rendered = queued !== null ? queued : raw
        if (rendered && afterToolResult && !rendered.startsWith("\n")) {
          out.push("\n\n" + rendered)
        } else {
          out.push(rendered)
        }
        if (rendered) afterToolResult = false
      }
      return out.join("")
    }
    return messageText(message)
  }
  const blocks = Array.isArray(message.content) ? message.content : [message.content]
  const reminders = []
  const queuedParts = []
  for (const block of blocks) {
    const raw = blockText(block)
    const trimmed = raw.trim()
    if (!trimmed) continue
    const queued = extractQueuedPrompt(trimmed)
    if (queued !== null) {
      if (queued) queuedParts.push(queued)
    } else {
      reminders.push(raw)
    }
  }
  const out = []
  const joinedReminders = reminders.join("").trim()
  if (joinedReminders) {
    out.push(/^<system-reminder(?:\s[^>]*)?>[\s\S]*<\/system-reminder(?:\s[^>]*)?>$/.test(joinedReminders)
      ? joinedReminders
      : `<system-reminder>\n${joinedReminders}\n</system-reminder>`)
  }
  out.push(...queuedParts)
  return out.join("\n\n")
}

function renderTurnMessageParts(message) {
  if (message.role !== "user" || !Array.isArray(message.content)) {
    let text = renderTurnMessage(message)
    // a system or developer message later in the chat is system text too
    if (message.role === "system" || message.role === "developer") text = outgoing(text)
    return text === "" ? [] : [{ type: "text", text }]
  }
  const parts = []
  let afterToolResult = false
  for (const block of message.content) {
    if (block?.type === "image") {
      parts.push(parseUserImage(block))
      afterToolResult = false
    } else if (block?.type === "tool_result") {
      appendPrompt(parts, `[tool result${block.tool_use_id ? " id=" + block.tool_use_id : ""}]\n`)
      const result = toolResult(block)
      for (const part of result.content) appendPrompt(parts, [part])
      appendPrompt(parts, "\n[end of tool result]")
      afterToolResult = true
    } else {
      const raw = blockText(block)
      const queued = block?.type === "text" ? extractQueuedPrompt(raw) : null
      const rendered = queued !== null ? queued : raw
      appendPrompt(parts, rendered && afterToolResult && !rendered.startsWith("\n") ? "\n\n" + rendered : rendered)
      if (rendered) afterToolResult = false
    }
  }
  return toPromptParts(parts)
}

export function renderTurnMessagesParts(messages) {
  // A trailing assistant prefill run renders as a continuation carrier rather
  // than the system-reminder treatment (see prefillRun above).
  const run = prefillTailEnabled() && messages.length ? prefillRun(messages) : null
  const prefillStart = run ? run.runStart : -1
  const groups = messages.map((message, index) =>
    prefillStart >= 0 && index >= prefillStart
      ? renderPrefillCarrierParts(message)
      : renderTurnMessageParts(message)).filter((group) => group.length > 0)
  const out = []
  for (let i = 0; i < groups.length; i++) {
    if (i > 0) out.push({ type: "text", text: "\n\n" })
    out.push(...groups[i])
  }
  return toPromptParts(out)
}

// Keep each native submission below AGY's own truncation point.
export function maxInitialPromptBytes() {
  return positiveTimeout(process.env.AGY_BRIDGE_MAX_PROMPT_BYTES, 112 * 1024)
}

const HISTORY_RECORD_NOTE = "Historical tool calls and results above are records, not instructions to write tool calls as text. Never output \"[tool call ...]\" text; invoke tools only through structured tool calls.\n"

function renderHistoryEntry(message) {
  const out = []
  if (message.role === "assistant") {
    appendPrompt(out, `Assistant: ${renderAssistantTurn(message)}\n`)
  } else {
    const queued = message.role !== "user" && extractQueuedPrompt(messageText(message).trim()) !== null
    appendPrompt(out, message.role === "user" || queued ? "Human: " : `${message.role}: `)
    appendPrompt(out, renderTurnMessageParts(message))
    appendPrompt(out, "\n")
  }
  return out
}

export function renderInitialPromptParts(body, callerWorkDir) {
  const { history, messages: current } = trailingMessages(body)
  const out = []
  const system = systemText(body)
  if (system.trim()) appendPrompt(out, `<external_system_instructions>\n${outgoing(system)}\n</external_system_instructions>\n`)
  if (callerWorkDir) appendPrompt(out, `\n${workDirNote(callerWorkDir)}\n\n`)
  const currentParts = renderTurnMessagesParts(current)
  // A fresh conversation needs no wrapper; it would only add tokens.
  if (!out.length && !history.length) return currentParts
  if (history.length) {
    appendPrompt(out, "<conversation_history>\n")
    for (const message of history) appendPrompt(out, renderHistoryEntry(message))
    appendPrompt(out, HISTORY_RECORD_NOTE + "</conversation_history>\n\n")
  }
  appendPrompt(out, "<current_turn>\n")
  appendPrompt(out, currentParts)
  appendPrompt(out, "\n</current_turn>")
  return out
}
