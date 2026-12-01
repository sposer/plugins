import fs from "node:fs"

// Native conversations that recorded a client request, by the request that
// continues them, least recently used first. Each owns its private directory
// and may also retain a live native agy process handle while idle.
const keptConversations = new Map()

// Live process handles in transit between keptConversations and an active
// TuiTurn (taken before turn.start, or returned by runTui before tuiMessage
// keeps or drops them). Counted toward AGY_BRIDGE_MAX_PROCS.
const claimedLives = new Set()

// Live process handles whose idempotent close() is in flight, counted toward
// AGY_BRIDGE_MAX_PROCS until the native PID finishes exiting.
const closingLives = new Map()

// Ensures at most one closed-promise cleanup listener per live handle across
// repeated hot turns on the same native process.
const watchedLives = new WeakSet()

let exitHooked = false

function isLiveHandle(live) {
  return Boolean(live && typeof live.close === "function")
}

function joinPromises(first, second) {
  if (!first) return second ?? null
  if (!second || first === second) return first
  return Promise.all([first, second]).then(() => {})
}

export function waitWithSignal(promise, signal) {
  if (!promise || signal?.aborted) return Promise.resolve()
  if (!signal) return promise
  return new Promise(resolve => {
    const done = () => {
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
    promise.finally(done)
  })
}

function removeDirectory(directory) {
  if (!directory) return
  fs.rm(directory, { force: true, recursive: true }, () => {})
}

function closeLiveSync(live) {
  if (typeof live?.closeSync !== "function") return
  try { live.closeSync() } catch {}
}

// This module runs inside a shared plugin host, so the synchronous exit
// handler delegates teardown to each live handle's native closeSync() (which
// checks whether the PTY already exited and cleans its scratch directory) and
// leaves process termination to the host.
function shutdownHotOnExit() {
  exitHooked = false
  for (const entry of keptConversations.values()) {
    const live = entry.conversation.live
    if (!isLiveHandle(live)) continue
    const { live: _, ...cold } = entry.conversation
    entry.conversation = cold
    entry.token = null
    closeLiveSync(live)
  }
  for (const live of [...claimedLives]) {
    claimedLives.delete(live)
    closeLiveSync(live)
  }
  for (const live of [...closingLives.keys()]) {
    closingLives.delete(live)
    closeLiveSync(live)
  }
}

function ensureExitHook() {
  if (exitHooked) return
  exitHooked = true
  process.once("exit", shutdownHotOnExit)
}

function releaseExitHookIfIdle() {
  if (!exitHooked || managedLiveCount() > 0) return
  exitHooked = false
  process.off("exit", shutdownHotOnExit)
}

function watchLiveClosed(live) {
  if (watchedLives.has(live) || typeof live.closed?.then !== "function") return
  watchedLives.add(live)
  const onClosed = () => {
    claimedLives.delete(live)
    for (const entry of keptConversations.values()) {
      if (entry.conversation.live === live) {
        const { live: _, ...cold } = entry.conversation
        entry.conversation = cold
        entry.token = null
        break
      }
    }
    releaseExitHookIfIdle()
  }
  live.closed.then(onClosed, onClosed)
}

function closeLive(live) {
  if (!isLiveHandle(live)) return Promise.resolve()
  const existing = closingLives.get(live)
  if (existing) return existing
  claimedLives.delete(live)
  ensureExitHook()
  let settled
  try {
    settled = Promise.resolve(live.close())
  } catch (error) {
    settled = Promise.reject(error)
  }
  const promise = settled
    .catch(() => {})
    .finally(() => {
      closingLives.delete(live)
      releaseExitHookIfIdle()
    })
  closingLives.set(live, promise)
  return promise
}

function detachAndCool(entry) {
  if (!isLiveHandle(entry.conversation.live)) return null
  const { live, ...cold } = entry.conversation
  entry.conversation = cold
  entry.token = null
  const closePromise = closeLive(live)
  const pending = joinPromises(entry.pendingClose, closePromise)
  entry.pendingClose = pending
  pending.finally(() => {
    if (entry.pendingClose === pending) entry.pendingClose = null
  })
  return closePromise
}

// decision: keep the native conversation of a completed turn and resume it
// with only the client's new messages; share AGY_BRIDGE_MAX_PROCS across
// active turns and hot-idle native processes, cooling the least recently used
// hot-idle instance back to a cold resumable directory when slots fill. Not a
// separate unbounded hot pool because idle agy processes hold ~105-140 MiB
// each and must stay bounded by the process limit
// (docs/decisions/004-resume-kept-agy-conversations.md).
export function maxKeptConversations() {
  const value = process.env.AGY_BRIDGE_MAX_CONVERSATIONS
  const parsed = Number(value)
  return value?.trim() && Number.isInteger(parsed) && parsed >= 0 ? parsed : 256
}

export function claimLive(live) {
  if (!isLiveHandle(live) || !live.alive || closingLives.has(live)) return
  claimedLives.add(live)
  watchLiveClosed(live)
  ensureExitHook()
}

export function releaseClaimedLive(live) {
  if (!live) return
  claimedLives.delete(live)
  releaseExitHookIfIdle()
}

export function hasClaimedLive(live) {
  return Boolean(live && claimedLives.has(live))
}

export function hotConversationCount() {
  let count = 0
  for (const entry of keptConversations.values()) {
    if (isLiveHandle(entry.conversation.live)) count++
  }
  return count
}

export function closingLiveCount() {
  return closingLives.size
}

export function managedLiveCount() {
  return hotConversationCount() + claimedLives.size + closingLives.size
}

export function keepConversation(key, conversation, { hot = false, token = null, pendingClose = null } = {}) {
  if (!conversation) return
  let stored = conversation
  let storedToken = null
  let closeWait = pendingClose ?? null
  if (isLiveHandle(conversation.live)) {
    if (hot && conversation.live.alive && !closingLives.has(conversation.live)) {
      claimedLives.delete(conversation.live)
      storedToken = typeof token === "string" && token ? token : null
      watchLiveClosed(conversation.live)
      ensureExitHook()
    } else {
      const { live, ...cold } = conversation
      stored = cold
      closeWait = joinPromises(closeWait, closeLive(live))
    }
  }
  const existing = keptConversations.get(key)
  keptConversations.delete(key)
  if (existing) {
    if (existing.conversation.directory !== stored.directory) {
      dropConversation(existing.conversation, existing.pendingClose)
    } else {
      closeWait = joinPromises(closeWait, existing.pendingClose)
      if (isLiveHandle(existing.conversation.live) && existing.conversation.live !== stored.live) {
        closeWait = joinPromises(closeWait, closeLive(existing.conversation.live))
      }
    }
  }
  const entry = { conversation: stored, token: storedToken, pendingClose: closeWait }
  if (closeWait) {
    closeWait.finally(() => {
      if (entry.pendingClose === closeWait) entry.pendingClose = null
    })
  }
  keptConversations.set(key, entry)
  const limit = maxKeptConversations()
  while (keptConversations.size > limit) {
    const [oldest, evicted] = keptConversations.entries().next().value
    keptConversations.delete(oldest)
    dropConversation(evicted.conversation, evicted.pendingClose)
  }
  releaseExitHookIfIdle()
}

export function takeConversation(key, matches) {
  const entry = keptConversations.get(key)
  if (!entry || !matches(entry.conversation)) return
  keptConversations.delete(key)
  if (isLiveHandle(entry.conversation.live)) {
    if (entry.conversation.live.alive && !closingLives.has(entry.conversation.live)) {
      claimedLives.add(entry.conversation.live)
      watchLiveClosed(entry.conversation.live)
      ensureExitHook()
    } else {
      const { live, ...cold } = entry.conversation
      entry.conversation = cold
      entry.token = null
      entry.pendingClose = joinPromises(entry.pendingClose, closeLive(live))
    }
  }
  return { conversation: entry.conversation, token: entry.token, pendingClose: entry.pendingClose }
}

// Closes a live handle and returns its cold conversation plus the close
// promise so the caller waits for PID exit before reusing the directory.
export function coolConversation(conversation) {
  if (!conversation || !isLiveHandle(conversation.live)) {
    return { conversation, closePromise: Promise.resolve() }
  }
  const { live, ...cold } = conversation
  return { conversation: cold, closePromise: closeLive(live) }
}

// Cools the least recently used hot-idle conversation, releasing its native PID
// while keeping its resumable directory in keptConversations.
export async function coolLeastRecentlyUsedHot(signal) {
  for (const entry of keptConversations.values()) {
    const closePromise = detachAndCool(entry)
    if (!closePromise) continue
    await waitWithSignal(closePromise, signal)
    return true
  }
  return false
}

// Waits for an already-closing live handle to finish releasing its slot.
export async function waitClosingLive(signal) {
  const first = closingLives.values().next()
  if (first.done) return false
  await waitWithSignal(first.value, signal)
  return true
}

// Cools oldest hot-idle entries until hot-idle + claimed lives fit maxManaged.
export function coolExcessHot(maxManaged) {
  let excess = hotConversationCount() + claimedLives.size - Math.max(0, maxManaged)
  if (excess <= 0) return
  for (const entry of keptConversations.values()) {
    if (excess <= 0) break
    if (!detachAndCool(entry)) continue
    excess--
  }
}

export function dropConversation(conversation, pendingClose = null) {
  if (!conversation) return Promise.resolve()
  const wait = joinPromises(pendingClose, isLiveHandle(conversation.live) ? closeLive(conversation.live) : null)
  if (!wait) {
    removeDirectory(conversation.directory)
    return Promise.resolve()
  }
  return wait.finally(() => removeDirectory(conversation.directory))
}
