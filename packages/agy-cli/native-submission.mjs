import { batchPrompt } from "./history-batches.mjs"
import { parseTuiInput } from "./tui-input.mjs"
import { maxInitialPromptBytes, mergePromptParts, outputFormatReminder, renderInitialPromptParts, renderTurnMessagesParts } from "./prompt-render.mjs"

// Only literal text may enter the editor; display control bytes from pasted
// client history as control pictures rather than interpreting them as keys.
function literalText(text) {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, char => {
    const code = char.charCodeAt(0)
    return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? "\u2421" : "\ufffd"
  })
}

// Prepare and validate before closing a pending tool. AGY places clipboard
// attachments after all text; markers retain each image's original position.
export function nativeSubmission(body, trailing, workDir, origin) {
  let turnParts
  if (!origin) turnParts = renderInitialPromptParts(body, workDir)
  else if (origin.recovery === "retry" && !origin.resultNotRecorded) turnParts = []
  else turnParts = renderTurnMessagesParts(trailing.messages)
  if (origin?.recovery) turnParts = mergePromptParts([{ type: "text", text:
    "Continue the interrupted task from the conversation above. Do not repeat tool calls already made. Use any client tool result below instead of running that call again.\n\n" }], turnParts)
  const parts = mergePromptParts(turnParts, outputFormatReminder(body))
  const maxPromptBytes = maxInitialPromptBytes()
  const images = []
  const text = parts.map(part => {
    if (part.type !== "image") return literalText(part.text)
    images.push(part)
    return `[Image ${images.length} is attached]`
  }).join("")
  let batches
  try {
    batches = batchPrompt(text, maxPromptBytes)
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    throw Object.assign(new Error(`agy bridge: the ${maxPromptBytes}-byte native prompt budget is too small to split this request`),
      { statusCode: 400, code: "context_length_exceeded" })
  }
  const prompt = batches.at(-1)
  const input = images.length ? [{ type: "text", text: prompt }, ...images] : undefined
  parseTuiInput(prompt, input)
  return { batches, prompt, parts: input }
}
