import fs from "node:fs"

// Native conversations that recorded a client request, by the request that
// continues them, least recently used first. Each owns its private directory.
const keptConversations = new Map()

// decision: keep the native conversation of a completed turn and resume it
// with only the client's new messages; not replay the whole history in every
// turn because the pasted prompt then grows with the history, fails once it
// outgrows one native request, and gives the model earlier tool steps as text.
// Not a resident agy per conversation because each idle process past the
// first holds 105 to 140 MiB of its own, to save about 0.5 s per turn; a kept
// conversation is a directory of about 1.3 MB
// (docs/decisions/004-resume-kept-agy-conversations.md).
export function maxKeptConversations() {
  const value = process.env.AGY_BRIDGE_MAX_CONVERSATIONS
  const parsed = Number(value)
  return value?.trim() && Number.isInteger(parsed) && parsed >= 0 ? parsed : 256
}

export function keepConversation(key, conversation) {
  const kept = keptConversations.get(key)
  keptConversations.delete(key)
  if (kept && kept.directory !== conversation.directory) dropConversation(kept)
  keptConversations.set(key, conversation)
  while (keptConversations.size > maxKeptConversations()) {
    const [oldest, evicted] = keptConversations.entries().next().value
    keptConversations.delete(oldest)
    dropConversation(evicted)
  }
}

export function takeConversation(key, matches) {
  const conversation = keptConversations.get(key)
  if (!conversation || !matches(conversation)) return
  keptConversations.delete(key)
  return conversation
}

export function dropConversation(conversation) {
  fs.rm(conversation.directory, { force: true, recursive: true }, () => {})
}
