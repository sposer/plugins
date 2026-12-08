import { createHash, timingSafeEqual } from "node:crypto"
import net from "node:net"
import { outgoing } from "./cloak.mjs"
import { UnsupportedContent } from "./bridge-util.mjs"
import {
  CONTEXT_NOTICE_RE,
  MAGPIE_PLACEHOLDER_NOTICE,
  PROTOCOL_NOTICE_START_RE,
  SYSTEM_REMINDER_RE,
  UNCLOSED_NOTICE_RE,
  blockText,
  extractQueuedPrompt,
  parseUserImage,
  resultText,
  stripMagpiePlaceholderNotice,
  trailingMessages,
} from "./request-normalize.mjs"

const CONTROL_LINE_LIMIT = 16 * 1024 * 1024
const sessions = new Map()
let controlServer
let controlServerPromise

// Exposed calls of turns that ended before the client returned their result,
// so the replay that serves the result can say why. Bounded; entries are read once.
const endedCalls = new Map()
const ENDED_CALLS_MAX = 64

export function rememberEndedCall(id, why) {
  endedCalls.delete(id)
  endedCalls.set(id, why)
  while (endedCalls.size > ENDED_CALLS_MAX) endedCalls.delete(endedCalls.keys().next().value)
}

export function takeEndedCall(id) {
  const why = endedCalls.get(id)
  endedCalls.delete(id)
  return why
}

export function registerControlSession(token, session) {
  sessions.set(token, session)
}

export function unregisterControlSession(token) {
  sessions.delete(token)
}

export function ensureControlServer() {
  if (controlServerPromise) return controlServerPromise
  controlServerPromise = new Promise((resolve, reject) => {
    const server = net.createServer((socket) => handleControlConnection(socket))
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      controlServer = server
      server.unref()
      resolve(server.address().port)
    })
  })
  return controlServerPromise
}

function tokenMatches(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false
  const a = createHash("sha256").update(left).digest()
  const b = createHash("sha256").update(right).digest()
  return timingSafeEqual(a, b)
}

function handleControlConnection(socket) {
  socket.setEncoding("utf8")
  let buffer = ""
  let handled = false
  socket.on("data", async (data) => {
    if (handled) return
    buffer += data
    if (buffer.length > CONTROL_LINE_LIMIT) {
      socket.destroy()
      return
    }
    const newline = buffer.indexOf("\n")
    if (newline < 0) return
    handled = true
    let message
    try { message = JSON.parse(buffer.slice(0, newline)) } catch {
      socket.end(JSON.stringify({ error: { code: -32700, message: "invalid control JSON" } }) + "\n")
      return
    }
    const proc = sessions.get(message?.token)
    if (!proc || !tokenMatches(message.token, proc.token)) {
      socket.end(JSON.stringify({ error: { code: -32603, message: "invalid or expired bridge session" } }) + "\n")
      return
    }
    try {
      if (message.kind === "list") {
        let failed = false
        socket.once("error", () => { failed = true })
        const payload = JSON.stringify({ result: { tools: proc.listTools() } }) + "\n"
        socket.end(payload, () => {
          if (!failed) proc.markToolsListed?.()
        })
        return
      }
      if (message.kind === "call") {
        await proc.acceptMcpCall(message, socket)
        return
      }
      socket.end(JSON.stringify({ error: { code: -32601, message: "unknown control request" } }) + "\n")
    } catch (error) {
      socket.end(JSON.stringify({ error: { code: -32603, message: String(error?.message ?? error) } }) + "\n")
    }
  })
  socket.on("error", () => {})
}

function isSkillResult(item) {
  if (item.call?.name === "Skill") return true
  const first = item.result?.content?.[0]
  return first?.type === "text" &&
    /^(?:Launching skill|Loaded skill instructions \(read-only\)): /.test(first.text || "")
}

function appendResultPart(results, index, part) {
  if (index < 0 || index >= results.length) {
    throw new UnsupportedContent("text beside a live tool_result; no matching tool companion")
  }
  const target = index
  const targetCall = results[target]?.call
  return results.map((item, i) => (targetCall ? item.call !== targetCall : i !== target) ? item : {
    ...item,
    result: {
      ...item.result,
      content: [...item.result.content, part],
    },
  })
}

function appendResultText(results, index, text) {
  return appendResultPart(results, index, { type: "text", text })
}

// Forward complete protocol-generated context notices, Claude Code hook outputs,
// and tool-companion blocks without turning arbitrary inline user instructions
// into MCP function_response text. Mid-turn queued_command prompts and follow-up
// user instructions after a rejected/stopped tool call set userSteered so the
// bridge replays them as a new native turn.
export function inspectToolTurn(results, body) {
  let out = results
  let userSteered = false
  const notices = []
  let seenResult = false
  let resultIndex = -1
  const stoppedByHookOrUser = out.some((item) => item.result?.isError &&
    /^(?:The user doesn't want to proceed with this tool use\.|User rejected tool use\b|Operation stopped by hook\b|Execution stopped by hook\b|Blocked by PreToolUse hook\b|Hook PreToolUse:\S+ denied\b|API Error: Request was aborted\.|\[Request interrupted by user\b)/.test(resultText(item.result).trim()))
  const userInterruption = /(?:The user sent (?:a new message while you were working|the following message)|The [^\r\n]+ plugin sent a message while you were working):/
  const nonUserSourceNotice = /^\[MESSAGE FROM NON-USER SOURCE - NOT USER INPUT\]\s*\n/
  const skillCompanion = /^\s*(?:Base directory for this skill:|ARGUMENTS:|Skill arguments:) /
  const imageCompanion = /^\[Image(?: source)?: [^\r\n]+\]$/
  const toolLoadedCompanion = /^Tools? loaded\.(?:\n\[id:[^\]\n]+\])*$/
  const loopNotice = /^\[\d+ prior \/loop wakeups? found nothing actionable; loop is healthy\.\]$/
  const tokenNoise = /^(?:<total_tokens>[^<]*<\/total_tokens>|Token usage: \S+; \S+ remaining|USD budget: \$\S+; \$\S+ remaining|Output tokens \u2014 turn: [^\r\n]+)$/
  const hookBoilerplateNoise = /^[A-Za-z][A-Za-z0-9_.-]*(?::\S+)? hook success:\s*(?:Success)?\s*$/
  const hookOutput = /^[A-Za-z][A-Za-z0-9_.-]*(?::\S+)? hook (?:additional context|success|blocking error(?: from command)?|stopped continuation|feedback):/
  const hookStoppedContinuation = /^[A-Za-z][A-Za-z0-9_.-]*(?::\S+)? hook stopped continuation:/
  const claudeMetaFeedback = /^(?:(?:Stop|SubagentStop|TeammateIdle|TaskCreated|TaskCompleted|PermissionRequest|PermissionDenied|PreCompact|PostCompact|Elicitation|ElicitationResult|ConfigChange|CwdChanged|FileChanged|WorktreeCreate|WorktreeRemove|InstructionsLoaded) hook feedback:\n[\s\S]+|UserPromptSubmit operation blocked by hook:\n[\s\S]+|The PermissionDenied hook indicated you may retry this tool call\.|The turn did not end: a tool call in your last message asked to end it, but another call in that message failed\.[\s\S]*|Your response above was stopped by a safety classifier \u2014 this is not a tool or API error\.[\s\S]*|The previous response failed to produce a valid tool call\. Please retry the tool call now\.|Your tool call was malformed and could not be parsed\. Please retry\.|Output token limit hit[\s\S]*|Your response (?:was cut off|above was cut off)[\s\S]*|\[Your previous response (?:had no visible output|reached the output limit)[\s\S]*\]|\[structured-output-enforce\][\s\S]*|\[projects-reply-gate\][\s\S]*|Linked in your reply but not sent:[\s\S]*|Goal check-in: \u00ab[\s\S]*)$/
  const isNoise = (value) => !value || tokenNoise.test(value) || hookBoilerplateNoise.test(value)
  for (const message of trailingMessages(body).messages) {
    const blocks = Array.isArray(message.content) ? message.content : [message.content]
    for (const block of blocks) {
      if (block?.type === "tool_result") {
        seenResult = true
        resultIndex = out.findIndex(item => item.block?.tool_use_id === block.tool_use_id)
        continue
      }
      if (block?.type === "image") {
        if (!seenResult) {
          // Same replay path as ordinary text before a live tool_result.
          // Keep the image on the request body so the new prompt can carry it;
          // never splice it into an MCP function response that has no result yet.
          userSteered = true
          continue
        }
        out = appendResultPart(out, resultIndex, parseUserImage(block))
        continue
      }
      const rawText = blockText(block)
      if (!seenResult && message.role === "user" && rawText.trim()) {
        // A user can steer a pending tool turn from either side of a tool_result.
        // Replay the instruction as a user prompt, never as an MCP tool response.
        userSteered = true
      }
      const text = stripMagpiePlaceholderNotice(rawText)
      if (text !== rawText && !notices.includes(MAGPIE_PLACEHOLDER_NOTICE)) {
        notices.push(MAGPIE_PLACEHOLDER_NOTICE)
      }
      const trimmed = text.trim()
      if (!trimmed) continue
      const preceding = out[resultIndex]
      const skillIndex = preceding && isSkillResult(preceding) ? resultIndex : -1
      const imageIndex = preceding?.result?.content?.some(part => part?.type === "image") ? resultIndex : -1
      const toolSearchIndex = preceding?.call?.name === "ToolSearch" ? resultIndex : -1
      if (message.role === "user" && skillCompanion.test(text)) {
        out = appendResultText(out, skillIndex, text)
        continue
      }
      if (message.role === "user") {
        if (extractQueuedPrompt(trimmed) !== null) {
          userSteered = true
          continue
        }
        if (nonUserSourceNotice.test(trimmed) && !/<task-notification\b/.test(trimmed)) {
          const check = trimmed.replace(CONTEXT_NOTICE_RE, "").replace(SYSTEM_REMINDER_RE, "")
          if (UNCLOSED_NOTICE_RE.test(check)) {
            throw new UnsupportedContent("text beside a live tool_result; send it after the tool response completes")
          }
          notices.push(trimmed)
          continue
        }
        if (imageCompanion.test(trimmed)) {
          out = appendResultText(out, imageIndex, trimmed)
          continue
        }
        if (toolLoadedCompanion.test(trimmed)) {
          out = appendResultText(out, toolSearchIndex, trimmed)
          continue
        }
        if (loopNotice.test(trimmed)) {
          notices.push(trimmed)
          continue
        }
        if (skillIndex >= 0 && /^#{1,6}\s+[^\r\n]*\b(?:skill|instructions)\b/i.test(trimmed) &&
          !isNoise(trimmed) && !PROTOCOL_NOTICE_START_RE.test(trimmed) &&
          !userInterruption.test(trimmed) && !hookOutput.test(trimmed) && !claudeMetaFeedback.test(trimmed)) {
          out = appendResultText(out, skillIndex, text)
          continue
        }
      }
      notices.push(...Array.from(text.matchAll(CONTEXT_NOTICE_RE), (match) => match[0]))
      const withoutNotices = text.replace(CONTEXT_NOTICE_RE, "")
      for (const match of withoutNotices.matchAll(SYSTEM_REMINDER_RE)) {
        const inner = match[1].trim()
        if (extractQueuedPrompt(inner) !== null || userInterruption.test(inner)) {
          userSteered = true
          continue
        }
        if (!isNoise(inner)) notices.push(inner)
      }
      const rest = withoutNotices.replace(SYSTEM_REMINDER_RE, "").trim()
      if (UNCLOSED_NOTICE_RE.test(rest)) {
        // Text that merely names a notice tag it does not close (a developer
        // message that quotes <system-reminder>, a user typing one, a hook's
        // context) is routed by who wrote it, never refused and never dropped.
        // A notice that opens and is cut short is still turned away.
        const wrapped = /^<system-reminder(?:\s[^>]*)?>\s*([\s\S]*?)\s*<\/system-reminder>$/.exec(trimmed)
        if (!wrapped && PROTOCOL_NOTICE_START_RE.test(rest)) {
          // a protocol notice that starts and is cut short: not a mention
          throw new UnsupportedContent("text beside a live tool_result; send it after the tool response completes")
        }
        if (wrapped || message.role === "system" || message.role === "developer") {
          // the gateway's wrapper for a developer message, or a system one
          const inner = wrapped ? wrapped[1] : rest
          if (extractQueuedPrompt(inner) !== null || userInterruption.test(inner)) userSteered = true
          else if (!isNoise(inner)) notices.push(outgoing(inner))
        } else if (message.role === "user") {
          userSteered = true
        } else if (!isNoise(rest)) {
          notices.push(outgoing(rest))
        }
        continue
      }
      if (message.role === "system" || message.role === "developer") {
        if (extractQueuedPrompt(rest) !== null || userInterruption.test(rest)) {
          userSteered = true
        } else if (!isNoise(rest)) {
          notices.push(outgoing(rest))
        }
      } else if (!isNoise(rest)) {
        if ((hookOutput.test(rest) || claudeMetaFeedback.test(rest)) && !userInterruption.test(rest)) {
          notices.push(rest)
        } else if (message.role === "user" || userSteered || stoppedByHookOrUser ||
          notices.some((item) => hookStoppedContinuation.test(item))) {
          userSteered = true
        } else {
          // text from neither the user nor the system (an assistant message
          // that landed after the result): the model is told it, as a notice
          notices.push(outgoing(rest))
        }
      }
    }
  }
  const finalResults = notices.length
    ? appendResultText(out, out.length - 1, `<system-reminder>\n${notices.join("\n\n")}\n</system-reminder>`)
    : out
  return { results: finalResults, userSteered }
}
