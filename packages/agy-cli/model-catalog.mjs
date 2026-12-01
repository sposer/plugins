import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { agyCandidates, spawnAgy, stopAgy } from "./platform.mjs"
import { agyRefusal } from "./usage.mjs"
import { catalogRows, storeCatalogRows } from "./model-ids.mjs"
import { backgroundBlocked } from "./signin.mjs"
import { currentHome } from "./account.mjs"
import { processExists } from "./proc.mjs"

// Known native model families to show until `agy models` answers.
const FALLBACK_MODELS = [
  { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)", effort: "high" },
  { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)", effort: "medium" },
  { id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)", effort: "low" },
  { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", effort: "high" },
  { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)", effort: "medium" },
  { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)", effort: "low" },
]

let cachedAgyPath
let cachedAgySearchKey

export function findAgy() {
  // Re-search whenever an input of the search changes (AGY_PATH, PATH/Path,
  // LOCALAPPDATA, home): a cached path from an old environment may be gone.
  const home = os.homedir()
  const env = process.env
  const searchKey = JSON.stringify([env.AGY_PATH, env.PATH, env.Path, env.LOCALAPPDATA, env.XDG_DATA_HOME, home])
  // and whenever the path found is gone: an agy removed while magpie ran
  // is installed again by the next sign-in, not spawned where it was
  if (cachedAgyPath && cachedAgySearchKey === searchKey) {
    try {
      fs.accessSync(cachedAgyPath, fs.constants.X_OK)
      return cachedAgyPath
    } catch {}
  }
  cachedAgyPath = null
  cachedAgySearchKey = searchKey
  const candidates = agyCandidates(env, home)
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      cachedAgyPath = candidate
      return candidate
    } catch {}
  }
  return null
}

// Ask for --settings once per binary so the list uses subscription rather than API-key settings.
const topHelpText = new Map()
function topHelp(agyPath) {
  let key = agyPath
  try {
    const st = fs.statSync(agyPath)
    key += `\0${st.mtimeMs}\0${st.size}`
  } catch {}
  let probe = topHelpText.get(key)
  if (!probe) {
    probe = execOnce(agyPath, ["--help"], { timeoutMs: 10_000, unrefTimer: true }).then(({ err, stdout, stderr, timedOut }) => {
      if (err || timedOut) topHelpText.delete(key)
      return stdout + stderr
    })
    topHelpText.set(key, probe)
  }
  return probe
}

export const MODELS_SETTINGS = JSON.stringify({ modelProvider: "" })

export async function modelsArgs(agyPath) {
  return /^\s*--settings\b/m.test(await topHelp(agyPath)) ? ["--settings", MODELS_SETTINGS, "models"] : ["models"]
}

function execOnce(file, args, opts = {}) {
  return new Promise((resolve) => {
    const { signal, unrefTimer, ...spawnOpts } = opts
    const cancelled = () => ({ err: new DOMException("the sign-in was cancelled", "AbortError"), stdout: "", stderr: "", code: null, timedOut: false })
    if (signal?.aborted) return resolve(cancelled())
    let child
    try {
      child = spawnAgy(file, args, {
        stdio: ["ignore", "pipe", "pipe"],
        ...spawnOpts,
        windowsHide: true,
      })
    } catch (err) {
      resolve({ err, stdout: "", stderr: "", code: null, timedOut: false })
      return
    }
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      signal?.removeEventListener("abort", onAbort)
      stopAgy(child)
      // A grandchild can hold the pipes open after the kill; never wait for close.
      resolve({ err: null, stdout, stderr, code: null, timedOut })
    }, opts.timeoutMs ?? 30_000)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      stopAgy(child)
      resolve(cancelled())
    }
    // Background work (the model catalog refresh) must never hold Node's exit.
    // A caller that awaits the result keeps the deadline referenced.
    if (unrefTimer) timer.unref?.()
    try {
      child.stdout.on("data", (data) => { stdout += data })
      child.stderr.on("data", (data) => { stderr += data })
      child.on("error", (err) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        resolve({ err, stdout, stderr, code: null, timedOut })
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", onAbort)
        resolve({ err: null, stdout, stderr, code, timedOut })
      })
      signal?.addEventListener("abort", onAbort, { once: true })
      if (signal?.aborted) onAbort()
    } catch (err) {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      stopAgy(child)
      resolve({ err, stdout, stderr, code: null, timedOut })
    }
  })
}

async function listAgyModels(agyPath) {
  // a listing nobody asked for doesn't run an agy that would start its own
  // Google sign-in (signin.mjs); the catalog it has stays
  if (await backgroundBlocked()) return null
  const { err, stdout, stderr, code, timedOut } = await execOnce(agyPath, await modelsArgs(agyPath), { timeoutMs: 15_000, unrefTimer: true })
  // null, not FALLBACK_MODELS: a failed listing must not overwrite a dynamic catalog.
  if (err || timedOut || code !== 0) {
    if (!err && !timedOut) noteRefusal(agyRefusal(`${stderr}\n${stdout}`))
    return null
  }
  noteRefusal("")
  return parseAgyModels(stdout)
}

// What the last `agy models` of each account said when Google turned the
// account away at agy's eligibility check (agyRefusal), "" when it listed.
// models() says it instead of serving a fallback list as if agy had
// answered, and a turn that then can't pick its model says it too.
const refusals = new Map()

function noteRefusal(why) {
  const home = currentHome() ?? ""
  if (why) refusals.set(home, why)
  else refusals.delete(home)
}

export function refusalOf() {
  return refusals.get(currentHome() ?? "") || ""
}

// parseAgyModels reads `agy models` output: one "<id>  <name>" per line.
function parseAgyModels(stdout) {
  const out = []
  for (const raw of String(stdout ?? "").split("\n")) {
    const line = raw.trim()
    if (!line) continue
    const match = /^(\S+)\s+(.+)$/.exec(line)
    if (!match) continue
    const id = match[1]
    const name = match[2].trim()
    const effort = /-(high|medium|low|minimal|xhigh|max)$/i.exec(id)?.[1]?.toLowerCase()
    out.push({ id, name, effort })
  }
  return out.length ? out : null
}

// A successful native listing verifies the account and seeds its model catalog.
export async function probeSignedIn(agy, { signal, fileStorage } = {}) {
  const cancelled = () => ({ ok: false, why: "the sign-in was cancelled" })
  if (signal?.aborted) return cancelled()
  // no sign-in stored, or one agy failed with: `agy models` would start
  // agy's own Google sign-in (on Windows, a browser no shim stops), so the
  // caller goes on to magpie's own sign-in link instead
  const blocked = await backgroundBlocked({ fresh: true })
  if (signal?.aborted) return cancelled()
  if (blocked) return { ok: false, why: blocked }
  const env = fileStorage ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" } : undefined
  const probe = await execOnce(agy, await modelsArgs(agy), { timeoutMs: 15_000, signal, env })
  if (signal?.aborted) return cancelled()
  const listed = !probe.err && !probe.timedOut && probe.code === 0 &&
    probe.stdout.split("\n").some(line => /^\S+\s+\S/.test(line.trim()))
  if (listed) {
    const list = parseAgyModels(probe.stdout)
    if (list) {
      useAgyPath(agy)
      storeListedCatalog(agy, list, Date.now())
    }
    return signal?.aborted ? cancelled() : { ok: true }
  }
  // Google turned the account away (#3501): signing in again took, and
  // Google still refuses it; say so, not agy's last line alone
  const refused = !probe.err && !probe.timedOut ? agyRefusal(`${probe.stderr}\n${probe.stdout}`) : ""
  if (refused) {
    noteRefusal(refused)
    return { ok: false, why: refused }
  }
  const why = probe.timedOut
    ? "`agy models` timed out after 15s"
    : `\`agy models\` says: ${(probe.stderr || probe.stdout || "").trim().split(/\r?\n/).filter(Boolean).at(-1) || probe.err?.message || `exit ${probe.code}`}`
  return { ok: false, why }
}

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"]
const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000
const MODEL_CATALOG_FAST_WAIT_MS = 500
const MODEL_CATALOG_RETRY_MS = 5_000

// Native model listings and refreshes belong to the selected account.
const modelStates = new Map()

function ms() {
  const home = currentHome() ?? ""
  let state = modelStates.get(home)
  if (!state) {
    state = {
      cachedModelCatalog: fallbackModelCatalog(),
      modelCatalogRefreshPromise: null,
    }
    modelStates.set(home, state)
  }
  return state
}

export function isFallbackCatalog() {
  return ms().cachedModelCatalog.isFallback
}

function catalogOf(entry) {
  return entry.catalog ??= buildModelCatalog(entry.list)
}

function modelFamilyId(model) {
  if (!model.effort) return ""
  return model.id.slice(0, -(model.effort.length + 1))
}

// Orchestrator pairs a planner (Carbon or Argon) with Gemini 4 Hydrogen,
// which applies edits and runs builds with agy's own tools. The bridge's session
// lets only the client's tools run (tui-workspace.mjs, default-agent.mjs), so the handoff
// can't happen here and an Orchestrator turn is its planner alone, at a fixed
// thinking level. It isn't listed, and a request naming it is told which
// model it would really get.
export function isOrchestrator(model) {
  const id = typeof model === "string" ? model : model?.id ?? ""
  const name = typeof model === "string" ? "" : model?.name ?? ""
  return /^gemini-[a-z0-9.]*-?orchestrator/i.test(id) || /^Orchestrator\b/i.test(name)
}

function orchestratorPlanner(id) {
  return /argon|g1-pro/i.test(id) ? "gemini-4-argon" : "gemini-4-carbon"
}

export function orchestratorRefusal(id) {
  const planner = orchestratorPlanner(id)
  return `agy bridge: ${id} (Orchestrator) is not served: its Gemini 4 Hydrogen handoff needs agy's own tools, which the bridge leaves to your client, so it would run as ${planner} alone. Choose ${planner}, or gemini-4-hydrogen, with the effort you want.`
}

function buildModelCatalog(list) {
  list = list.filter(model => !isOrchestrator(model))
  const raw = new Map(list.map(model => [model.id, model]))
  const families = new Map()
  for (const model of list) {
    const id = modelFamilyId(model)
    if (!id) continue
    if (!families.has(id)) families.set(id, [])
    families.get(id).push(model)
  }
  for (const [id, variants] of families) {
    const efforts = new Set(variants.map(model => model.effort))
    if (variants.length < 2 || efforts.size !== variants.length || raw.has(id)) {
      families.delete(id)
    }
  }

  const models = []
  const routes = new Map()
  const added = new Set()
  for (const model of list) {
    const id = modelFamilyId(model)
    const family = families.get(id)
    if (!family) {
      models.push(model)
      continue
    }
    if (added.has(id)) continue
    added.add(id)
    const sorted = [...family].sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort))
    const efforts = sorted.map(variant => variant.effort)
    const byEffort = new Map(sorted.map(variant => [variant.effort, variant.id]))
    const defaultEffort = byEffort.has("high") ? "high" : efforts[efforts.length - 1]
    const defaultModel = sorted.find(variant => variant.effort === defaultEffort)
    const baseName = defaultModel.name.replace(/\s+\((?:minimal|low|medium|high|xhigh|max)\)$/i, "").trim()
    models.push({
      id,
      name: baseName && baseName !== defaultModel.id ? baseName : id,
      variants: efforts,
    })
    routes.set(id, { byEffort, efforts, defaultEffort })
  }
  // agy publishes only medium for this family, so the generic multi-variant
  // grouping above cannot supply its verified bare-name alias.
  if (raw.has("gpt-oss-120b-medium") && !raw.has("gpt-oss-120b") && !routes.has("gpt-oss-120b")) {
    models.push({ id: "gpt-oss-120b", name: "GPT-OSS 120B" })
    routes.set("gpt-oss-120b", {
      byEffort: new Map([["medium", "gpt-oss-120b-medium"]]),
      efforts: ["medium"],
      defaultEffort: "medium",
    })
  }
  return { models, routes, raw }
}

export function selectTerminalModel(agyPath, model, body, headers) {
  // Serve from the same account catalog used for discovery, without running a
  // second CLI process on the request path.
  useAgyPath(agyPath)
  const { routes, raw } = catalogOf(ms().cachedModelCatalog)
  const effort = requestedEffort(body, headers)
  const family = routes.get(model)
  if (!family) return { model, effort: raw.get(model)?.effort ? "" : effort }
  let selected = family.defaultEffort
  if (effort) {
    const target = EFFORT_ORDER.indexOf(effort)
    let bestDistance = Infinity
    // Variants are sorted in ascending order: equal distances choose the
    // higher native effort, as in model discovery's existing routing.
    for (const variant of family.efforts) {
      const distance = Math.abs(EFFORT_ORDER.indexOf(variant) - target)
      if (distance <= bestDistance) {
        selected = variant
        bestDistance = distance
      }
    }
  }
  return { model: family.byEffort.get(selected), effort: "" }
}

function fallbackModelCatalog(agyPath = null, { replace = false } = {}) {
  // The usage reader names ids on its windows from the catalog being served;
  // a new account's static start doesn't replace another account's real list.
  if (replace || !catalogRows()) storeCatalogRows(FALLBACK_MODELS)
  return { agyPath, list: FALLBACK_MODELS, catalog: null, isFallback: true, fetchedAt: 0, lastAttemptAt: null }
}

// Keep the last native list for a cold start while a refresh runs.
const SAVED_CATALOG_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000

function modelCatalogFile() {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(base, "magpie-agy-bridge", "models.json")
}

// catalogKey is the account's entry for agyPath in models.json: agy's own
// account keeps the executable's path as before, another account adds its
// home (#1229).
function catalogKey(agyPath) {
  const home = currentHome()
  return home ? `${agyPath}#${path.basename(home)}` : agyPath
}

function validModelRow(row) {
  return row && typeof row.id === "string" && /^\S+$/.test(row.id) && typeof row.name === "string" &&
    (row.effort === undefined || EFFORT_ORDER.includes(row.effort))
}

function readSavedCatalog(agyPath) {
  if (!agyPath) return null
  try {
    const data = JSON.parse(fs.readFileSync(modelCatalogFile(), "utf8"))
    const entry = data?.version === 1 && data.byAgy && Object.hasOwn(data.byAgy, catalogKey(agyPath)) ? data.byAgy[catalogKey(agyPath)] : null
    if (!entry || !Number.isFinite(entry.at) || Date.now() - entry.at > SAVED_CATALOG_MAX_AGE_MS) return null
    // A half-written or hand-edited file means "unknown": the fallback serves.
    if (!Array.isArray(entry.list) || !entry.list.length || !entry.list.every(validModelRow)) return null
    return entry.list.map(savedRow)
  } catch {
    return null
  }
}

function savedRow({ id, name, effort }) {
  return effort ? { id, name, effort } : { id, name }
}

// Hold a short-lived lockfile around read-merge-rename so concurrent bridge
// processes do not overwrite one another's native model listings.
function withStateLock(file, fn) {
  const lock = `${file}.lock`
  let fd = null
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const waitBuf = new Int32Array(new SharedArrayBuffer(4))
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        fd = fs.openSync(lock, "wx", 0o600)
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid }))
        break
      } catch (error) {
        if (error?.code !== "EEXIST") break
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 5_000) {
            const owner = JSON.parse(fs.readFileSync(lock, "utf8"))
            if (Number.isSafeInteger(owner.pid) && owner.pid > 0) {
              if (!processExists(owner.pid)) fs.unlinkSync(lock)
            }
          }
        } catch {}
        Atomics.wait(waitBuf, 0, 0, 5)
      }
    }
    if (fd === null) return
    return fn()
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch {}
      try { fs.unlinkSync(lock) } catch {}
    }
  }
}

function saveCatalog(agyPath, list) {
  if (!agyPath) return
  const file = modelCatalogFile()
  try {
    withStateLock(file, () => {
      let byAgy = {}
      try {
        const data = JSON.parse(fs.readFileSync(file, "utf8"))
        if (data?.version === 1 && data.byAgy && typeof data.byAgy === "object") byAgy = data.byAgy
      } catch {}
      const key = catalogKey(agyPath)
      byAgy[key] = { at: Date.now(), list: list.map(savedRow) }
      const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
      fs.writeFileSync(temp, JSON.stringify({ version: 1, byAgy }) + "\n", { mode: 0o600 })
      fs.renameSync(temp, file)
    })
  } catch {}
}

function startingModelCatalog(agyPath) {
  const saved = readSavedCatalog(agyPath)
  if (!saved) return fallbackModelCatalog(agyPath, { replace: true })
  storeCatalogRows(saved)
  return { agyPath, list: saved, catalog: null, isFallback: false, fetchedAt: 0, lastAttemptAt: null }
}

function useAgyPath(agyPath) {
  if (ms().cachedModelCatalog.agyPath === agyPath) return
  ms().cachedModelCatalog = startingModelCatalog(agyPath)
  ms().modelCatalogRefreshPromise = null
}

function storeListedCatalog(agyPath, list, lastAttemptAt) {
  saveCatalog(agyPath, list)
  // The usage reader names ids on its windows from the catalog being served.
  storeCatalogRows(list)
  ms().cachedModelCatalog = {
    agyPath,
    list,
    catalog: null,
    isFallback: false,
    fetchedAt: Date.now(),
    lastAttemptAt,
  }
}

// OpenCode reads the model list again when an account's background refresh settles.
export function catalogWarming() {
  const pending = [...modelStates.values()].map(state => state.modelCatalogRefreshPromise).filter(Boolean)
  return pending.length ? Promise.allSettled(pending) : null
}

// A native listing may outlast the host's models() deadline. Wait briefly and
// keep the last successful catalog when the refresh fails.
export async function loadModelCatalog(agyPath) {
  useAgyPath(agyPath)
  const state = ms()
  const current = state.cachedModelCatalog
  const now = Date.now()
  if (!agyPath || !current.isFallback && now - current.fetchedAt < MODEL_CATALOG_TTL_MS) return catalogOf(current)
  if (!state.modelCatalogRefreshPromise &&
      (current.lastAttemptAt === null || now - current.lastAttemptAt >= MODEL_CATALOG_RETRY_MS)) {
    current.lastAttemptAt = now
    const refresh = listAgyModels(agyPath).then(list => {
      if (list?.length && state.cachedModelCatalog === current) storeListedCatalog(agyPath, list, now)
    }).catch(() => {}).finally(() => {
      if (state.modelCatalogRefreshPromise === refresh) state.modelCatalogRefreshPromise = null
    })
    state.modelCatalogRefreshPromise = refresh
  }
  if (state.modelCatalogRefreshPromise) {
    let timer
    try {
      await Promise.race([state.modelCatalogRefreshPromise, new Promise(resolve => {
        timer = setTimeout(resolve, MODEL_CATALOG_FAST_WAIT_MS)
      })])
    } finally {
      clearTimeout(timer)
    }
  }
  return catalogOf(state.cachedModelCatalog)
}

export function modelLimits(id) {
  const family = id.replace(/\[1m\]$/i, "").replace(/-(?:minimal|low|medium|high|xhigh|max)$/i, "")
  if (/^(?:gemini-4-argon|gemini-3\.8-flash)$/i.test(family)) return { context: 1048576, output: 65536 }
  // Gemini 4 Carbon (Ultra plans): the numbers Antigravity's own model list gives it
  if (/^gemini-4-carbon$/i.test(family)) return { context: 1048576, output: 262144 }
  if (/^claude-(?:opus|sonnet)-5-5$/i.test(family)) return { context: 1000000, output: 64000 }
  // Antigravity's own model list (internal/provider/testdata/antigravity-models-2026-10-20.json
  // in magpie): maxTokens/maxOutputTokens
  if (/^claude-(?:sonnet-4-6|opus-4-6)(?:-thinking)?$/i.test(family)) return { context: 250000, output: 64000 }
  if (/^gemini-3\.5-flash$/i.test(family)) return { context: 1048576, output: 65536 }
  if (/^gemini-3\.1-flash-lite$/i.test(family)) return { context: 1048576, output: 65535 }
  // Gemini 4 Hydrogen: Google's own API listing (models.dev's google provider)
  if (/^gemini-4-hydrogen$/i.test(family)) return { context: 1048576, output: 65536 }
  if (/^gpt-oss-120b$/i.test(family)) return { context: 131072, output: 32768 }
  return undefined
}

function normalizeEffort(value) {
  const direct = String(value || "").trim().toLowerCase()
  if (direct === "ultra") return "max"
  return EFFORT_ORDER.includes(direct) ? direct : ""
}

function requestedEffort(body, headers) {
  const forced = normalizeEffort(process.env.AGY_BRIDGE_EFFORT)
  if (forced) return forced
  const thinking = body.thinking?.type
  if (thinking === "disabled") return ""
  // decision: prefer Magpie's picked level; not the translated body because
  // protocol limits and output caps can lower the body's thinking budget.
  const picked = normalizeEffort(new Headers(headers).get("x-magpie-effort"))
  if (picked) return picked
  const generic = [body.reasoning_effort, body.reasoningEffort, body.reasoning?.effort,
    body.generationConfig?.thinkingConfig?.thinkingLevel].map(normalizeEffort).find(Boolean)
  if (generic) return generic
  if (thinking !== "enabled" && thinking !== "adaptive") return ""
  const direct = normalizeEffort(body.output_config?.effort)
  if (direct) return direct
  const budget = Number(body.thinking?.budget_tokens)
  if (!Number.isFinite(budget) || budget <= 0) return ""
  if (budget <= 4096) return "low"
  if (budget <= 12000) return "medium"
  if (budget <= 24000) return "high"
  return "xhigh"
}
