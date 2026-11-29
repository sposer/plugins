import { randomUUID } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { baseBody } from "./testkit.mjs"

export const request = baseBody({ tools: [], messages: [
  { role: "user", content: "The test word is lemon." },
  { role: "assistant", content: "Noted." },
  { role: "user", content: "What is the test word?" },
] })

export const scopedPendingInit = (headers = {}) => ({
  headers: {
    "X-Magpie-Session": "original",
    "X-Magpie-Work-Dir": "/workspace/project",
    "X-Magpie-Effort": "medium",
    ...headers,
  },
})

export const scopedPendingRequest = (overrides = {}) => baseBody({
  system: "Follow workspace rules.",
  messages: [
    { role: "user", content: "The test word is lemon." },
    { role: "assistant", content: "Noted." },
    { role: "user", content: "Read lemon.txt." },
  ],
  ...overrides,
})

// Answers as runTui does when the bridge keeps conversations: in a new one,
// or in the resumed one with one more request (native describe() fields only).
export function answerKept(kit, conversations, { keep, resume }) {
  if (!keep) return { text: "lemon" }
  const conversation = resume
    ? { directory: resume.directory, id: resume.id, inputs: resume.inputs + 1 }
    : { directory: fs.mkdtempSync(path.join(kit.tmp, "conversation-")), id: randomUUID(), inputs: 1 }
  conversations.push(conversation)
  return { text: "lemon", conversation }
}

export const after = (body, reply, text) => ({ ...body, messages: [...body.messages,
  { role: "assistant", content: reply.content }, { role: "user", content: text },
] })

export async function removed(directory) {
  for (let i = 0; i < 100 && fs.existsSync(directory); i++) await delay(10)
  return !fs.existsSync(directory)
}

export const waitAbort = signal => signal.aborted
  ? Promise.resolve(null)
  : new Promise(resolve => signal.addEventListener("abort", () => resolve(null), { once: true }))

// Calls the first bridge tool and returns its result, or ends quietly once the turn is aborted.
export const callOnce = kit => async (_file, { mcp, signal }) => {
  if (!mcp) return { text: "text-only turn" }
  const call = await Promise.race([
    kit.control({ token: mcp.token, kind: "call", name: mcp.tools[0].name, arguments: { path: "lemon.txt" } }),
    once(signal, "abort").then(() => null),
  ])
  if (!call) throw Object.assign(new Error("turn cancelled"), { statusCode: 499 })
  return { text: call.result.content[0].text }
}

export const INVALID_GIF = { type: "image", source: { type: "base64", media_type: "image/gif", data: "AAAA" } }

export const withResult = (initial, content, value) => ({ ...initial, stream: false, messages: [...initial.messages,
  { role: "assistant", content }, { role: "user", content: [{ type: "tool_result", tool_use_id: content.at(-1).id, content: value }] },
] })
