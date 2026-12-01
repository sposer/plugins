import fs from "node:fs/promises"
import path from "node:path"

// AGY 1.5.21 shortens an individual USER_INPUT around 192 KB. This bounds
// each native step, not the client's request or the model's context window.
const STEP_BYTES = 144 * 1024

export function nativeInput(text) {
  if (Buffer.byteLength(text) <= STEP_BYTES) return { prompt: text }
  // decision: supply multiple user steps to one invocation; not preload in
  // separate model turns because each acknowledgement incurs a generation and
  // the first turn freezes the conversation's agent instructions (ADR-009).
  const bytes = Buffer.from(text)
  const inputSteps = []
  for (let start = 0; start < bytes.length;) {
    let end = Math.min(start + STEP_BYTES, bytes.length)
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
    // Prefer complete lines so a tool record or word rarely spans two steps.
    if (end < bytes.length) {
      const window = end - 8192
      const newline = bytes.subarray(window, end).lastIndexOf(10)
      if (newline !== -1) end = window + newline + 1
    }
    inputSteps.push(bytes.toString("utf8", start, end))
    start = end
  }
  return { prompt: "The following user messages are consecutive parts of one request. Read them in order and answer the complete request.", inputSteps }
}

// In the private workspace only. The default agent already has a PreToolUse
// gate; preserve it. The hook returns literal JSON, never shell source from a
// prompt, and consumes the input once even if a tool needs a second invocation.
export async function stageInputSteps(cwd, inputSteps) {
  if (!inputSteps?.length) return
  const dir = path.join(cwd, ".agents")
  const config = path.join(dir, "hooks.json")
  const hooks = await fs.readFile(config, "utf8").then(JSON.parse, error => {
    if (error.code !== "ENOENT") throw error
    return {}
  })
  const payload = path.join(dir, "input-steps.json")
  const quote = s => `'${s.replaceAll("'", `'\\''`)}'`
  // Hook processes are not guaranteed to start in the workspace directory.
  const file = quote(payload)
  const command = `if [ -f ${file} ]; then cat ${file} && rm -f ${file}; else printf '{}'; fi`
  hooks["magpie-input"] = { PreInvocation: [{ type: "command", command }] }
  await fs.writeFile(payload, JSON.stringify({ injectSteps: inputSteps.map(userMessage => ({ userMessage })) }), { mode: 0o600 })
  await fs.writeFile(config, JSON.stringify(hooks), { mode: 0o600 })
}
