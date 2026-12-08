import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { terminalCredential, tokenFile } from "./account.mjs"
import { digest, stableJSON } from "./bridge-util.mjs"
import { writeDefaultAgentFiles } from "./default-agent.mjs"
import { processExists } from "./proc.mjs"

const ROOT_PREFIX = "magpie-agy-tui-"
// Names the bridge process that owns a private directory. A restarted
// container can give its new process the old PID; the start time differs.
const OWNER_FILE = "owner.json"
const OWNER = { pid: process.pid, origin: Math.round(performance.timeOrigin) }
const SWEEP_EVERY = 60 * 60 * 1000
let sweptAt = -Infinity
const BRIDGE_SERVER = "bridge"
const BRIDGE_PREFIX = `mcp_${BRIDGE_SERVER}_`
export const CUSTOM_AGENT = "main"
const CUSTOM_AGENT_NAME_RE = /^[a-zA-Z0-9_-]+$/
const BRIDGE_AGENT_DESCRIPTION = "Bridges only client-declared tools"
// AGY retains the first agent instruction across disk resumes, including a
// later turn that adds tools. Actual permissions and declarations are per turn.
const BRIDGE_INSTRUCTIONS = [
  "Use only the client MCP tools for tool calls.",
  `Every client tool referenced by bare name \`<name>\` in external instructions or conversation history is declared as \`${BRIDGE_PREFIX}<name>\` when available for the current turn (for example, \`shell\` is \`${BRIDGE_PREFIX}shell\` and \`read_file\` is \`${BRIDGE_PREFIX}read_file\`).`,
  `Any tool without the \`${BRIDGE_PREFIX}\` prefix, including \`list_resources\`, \`read_resource\`, and \`manage_task\`, is a disabled tool: never call it and never treat those tools as the only available tools.`,
].join(" ")
const MCP_SERVER_PATH = fileURLToPath(new URL("./mcp-server.mjs", import.meta.url))
// Local action namespaces in https://antigravity.google/docs/permissions?tab=cli.
const DENY_LOCAL = ["read_file", "write_file", "read_url", "execute_url", "download_url", "command", "unsandboxed"]
  .map(action => `${action}(*)`)

function tuiError(message, statusCode = 502) {
  return Object.assign(new Error(`agy bridge: ${message}`), { statusCode })
}

export const bridgeModelName = name => `${BRIDGE_PREFIX}${name}`

export function bridgeToolNames(mcp) {
  if (mcp === undefined) return []
  if (!Array.isArray(mcp?.tools) || !Number.isInteger(mcp.port) || mcp.port < 1 || mcp.port > 65535 ||
      typeof mcp.token !== "string" || !mcp.token) {
    throw tuiError("invalid TUI MCP configuration")
  }
  const names = mcp.tools.map(tool => tool?.name)
  // These names go inside individual permission selectors, never as patterns.
  if (names.some(name => typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name))) {
    throw tuiError("invalid TUI MCP tool name", 400)
  }
  return names
}

// Removes private directories whose bridge process is gone, including the
// conversations it kept for resumption. A directory without an owner file
// (still being created, or from an older bridge) stays.
async function sweep() {
  const now = performance.now()
  if (now - sweptAt < SWEEP_EVERY) return
  sweptAt = now
  const tmp = os.tmpdir()
  for (const name of await fs.readdir(tmp).catch(() => [])) {
    if (!name.startsWith(ROOT_PREFIX)) continue
    const dir = path.join(tmp, name)
    let owner
    try { owner = JSON.parse(await fs.readFile(path.join(dir, OWNER_FILE), "utf8")) } catch { continue }
    const gone = owner?.pid === OWNER.pid ? owner.origin !== OWNER.origin : !processExists(owner?.pid)
    if (gone) await fs.rm(dir, { force: true, recursive: true }).catch(() => {})
  }
}

function normalizeAgentName(agent) {
  const name = agent === undefined ? CUSTOM_AGENT : agent
  if (name === null || name === "") return null
  if (typeof name !== "string" || !CUSTOM_AGENT_NAME_RE.test(name)) {
    throw tuiError("invalid TUI agent name", 400)
  }
  return name
}

// Writes a private custom agent definition under .agents/agents/<name>/agent.md
// and clears default-agent files so neither layout leaks across workspace reuse.
async function writeCustomAgentFiles(cwd, { name, instructions, inheritCustomizations = false }) {
  const agentName = normalizeAgentName(name)
  if (!agentName) throw tuiError("invalid TUI agent name", 400)
  const agents = path.join(cwd, ".agents")
  const agentsDir = path.join(agents, "agents")
  const agentDir = path.join(agentsDir, agentName)
  await fs.rm(path.join(cwd, "AGENTS.md"), { force: true })
  await fs.rm(path.join(agents, "skills.json"), { force: true })
  await fs.rm(path.join(agents, "hooks.json"), { force: true })
  await fs.rm(path.join(agents, "input-steps.json"), { force: true })
  await fs.rm(path.join(agents, "tool-gate.cmd"), { force: true })
  await fs.rm(agentsDir, { force: true, recursive: true })
  await fs.mkdir(agentDir, { recursive: true, mode: 0o700 })
  await fs.writeFile(path.join(agentDir, "agent.md"), [
    "---",
    `name: ${agentName}`,
    `description: ${BRIDGE_AGENT_DESCRIPTION}`,
    "mainAgent: true",
    "subagent: false",
    "tools: []",
    "inheritMcp: true",
    `inheritCustomizations: ${inheritCustomizations ? "true" : "false"}`,
    "excludeDefaultComponents: true",
    "---",
    instructions,
    "",
  ].join("\n"), { mode: 0o600 })
}

const STRIPPED_ENV = [
  "ANTIGRAVITY_GEMINI_DIR", "ANTIGRAVITY_CONFIG_REL_DIR",
  "ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_EXECUTABLE_DATA_DIR", "ANTIGRAVITY_PROJECT_ID",
  "AGY_CLI_INTERACTIVE_HEADLESS", "AGY_CLI_NONINTERACTIVE_HEADLESS", "AGY_CLI_OSC7501_MESSAGES",
]

function buildLocalEnv(home, env, credential) {
  const local = {
    ...env,
    HOME: home,
    ...(credential?.adc ? { GOOGLE_APPLICATION_CREDENTIALS: credential.file } : {}),
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    SHELL: "/bin/sh",
    TERM: "xterm-256color",
    NO_COLOR: undefined,
    AGY_CLI_DISABLE_AUTO_UPDATE: env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "true",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
    SSH_CONNECTION: env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
  }
  for (const name of STRIPPED_ENV) delete local[name]
  return local
}

export function workspaceBrain(root) {
  return path.join(path.dirname(tokenFile(path.join(root, "home"))), "brain")
}

// Mirrors tui-input.mjs clipboard environment paths so a hot PTY launched on a
// text-only turn can still attach clipboard images on later hot turns.
export function hotClipboardEnv(clipRoot, env) {
  const bin = path.join(clipRoot, "clipboard-bin")
  const dir = path.join(clipRoot, "clipboard-data")
  const runtime = path.join(clipRoot, "clipboard-runtime")
  const local = {
    ...env,
    PATH: `${bin}:${env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
    AGY_TUI_CLIPBOARD_DIR: dir,
    XDG_RUNTIME_DIR: runtime,
    WAYLAND_DISPLAY: "agy-private-clipboard",
  }
  delete local.DISPLAY
  delete local.WAYLAND_SOCKET
  return local
}

export async function clearStagedClipboard(clipRoot) {
  if (!clipRoot) return
  const dir = path.join(clipRoot, "clipboard-data")
  await fs.rm(path.join(dir, "image"), { force: true }).catch(() => {})
  await fs.rm(path.join(dir, "mime"), { force: true }).catch(() => {})
}

async function credentialFingerprint(env) {
  const credential = terminalCredential(env)
  const home = env.HOME ? path.resolve(env.HOME) : null
  if (!credential) return { home, adc: false, file: null, sha256: null }
  let sha256 = null
  try {
    sha256 = digest(await fs.readFile(credential.file))
  } catch (err) {
    if (err.code !== "ENOENT") throw err
  }
  return { home, adc: Boolean(credential.adc), file: credential.file, sha256 }
}

// Computes the compatibility key of a hot PTY session without touching the
// workspace. Any change to executable, model/effort/agent, effective child env,
// account/credential bytes, or MCP port/token/tools produces a distinct key.
export async function hotSessionKey({ root, clipRoot, agyPath, model, effort, agent, env, mcp }) {
  const agentName = normalizeAgentName(agent)
  const credential = terminalCredential(env)
  const home = path.join(root, "home")
  const childEnv = hotClipboardEnv(clipRoot, buildLocalEnv(home, env, credential))
  const normalizedEnv = {}
  for (const [key, value] of Object.entries(childEnv)) {
    if (value !== undefined) normalizedEnv[key] = String(value)
  }
  return digest(stableJSON({
    agyPath: path.resolve(agyPath),
    model,
    effort: effort ?? null,
    agent: agentName,
    env: normalizedEnv,
    identity: await credentialFingerprint(env),
    mcp: mcp ? { port: mcp.port, token: mcp.token, tools: mcp.tools } : null,
  }))
}

// Writes the private configuration of one launch. A kept conversation's
// directory gets it again: its MCP port and token belong to the new turn.
// decision: default TUI sessions to a private custom agent (`main`) with
// `tools: []` and keep agy's default agent behind the `custom_agent` option;
// not stay on the default agent only (ADR-005) because Google reverted the
// 4x custom-agent quota billing on 2026-11-30 (antigravity-cli#1890) and the
// custom agent removes agy's built-in tool declarations and PreToolUse hook
// spawns; not drop the default-agent fallback because upstream custom-agent
// billing or discovery semantics can regress without a plugin release.
// Revisit when agy exposes a stable non-agent flag to strip built-in tools
// or when the default-agent fallback is no longer needed
// (docs/decisions/008-default-to-custom-main-agent.md).
export async function setupWorkspace(root, env, mcp, toolNames, agent = CUSTOM_AGENT, inheritCustomizations = false) {
  const agentName = normalizeAgentName(agent)
  const home = path.join(root, "home")
  const cwd = path.join(root, "work")
  const cli = path.dirname(tokenFile(home))
  const cache = path.join(cli, "cache")
  await fs.mkdir(cwd, { recursive: true, mode: 0o700 })
  await fs.mkdir(cache, { recursive: true, mode: 0o700 })

  // Do not load settings, MCP, plugins or other state from the selected HOME.
  const credential = terminalCredential(env)
  let token
  if (credential && !credential.adc) {
    try { token = await fs.readFile(credential.file) } catch (err) {
      if (err.code !== "ENOENT") throw err
    }
  }
  // A kept conversation signs in only as its account does now.
  if (token) await fs.writeFile(tokenFile(home), token, { mode: 0o600 })
  else await fs.rm(tokenFile(home), { force: true })
  const write = (file, object) => fs.writeFile(file, JSON.stringify(object), { mode: 0o600 })
  // --settings in 1.5.18 does not accept strictMode. Trust only the empty
  // workspace created above; trusting it does not override the explicit denies.
  const bridge = toolNames.length > 0
  const geminiDir = path.dirname(cli)
  const config = path.join(geminiDir, "config")
  await write(path.join(cli, "settings.json"), {
    strictMode: true,
    trustedWorkspaces: [cwd],
    permissions: {
      allow: toolNames.map(name => `mcp(${BRIDGE_SERVER}/${name})`),
      ask: [],
      deny: bridge ? DENY_LOCAL : [...DENY_LOCAL, "mcp(*)"],
    },
  })
  if (agentName) {
    await writeCustomAgentFiles(cwd, { name: agentName, instructions: BRIDGE_INSTRUCTIONS, inheritCustomizations })
  } else {
    // Fallback mode on agy's default agent: agy also offers its own tools, so
    // the hook denies every call but the client's, including those no permission
    // covers, such as subagents and questions to the terminal user.
    await fs.rm(path.join(cwd, ".agents", "agents"), { force: true, recursive: true })
    await fs.rm(path.join(cwd, ".agents", "input-steps.json"), { force: true })
    await writeDefaultAgentFiles(cwd, {
      instructions: BRIDGE_INSTRUCTIONS,
      allowed: toolNames.map(bridgeModelName),
      geminiDir,
    })
  }
  if (bridge) {
    // Use the same stdio configuration written by `agy mcp add` in the private HOME.
    await fs.mkdir(config, { recursive: true, mode: 0o700 })
    await write(path.join(config, "mcp_config.json"), { mcpServers: {
      [BRIDGE_SERVER]: {
        command: process.execPath,
        args: [MCP_SERVER_PATH],
        env: { AGY_BRIDGE_CONTROL_PORT: String(mcp.port), AGY_BRIDGE_TOKEN: mcp.token },
      },
    } })
  } else {
    await fs.rm(path.join(config, "mcp_config.json"), { force: true })
  }
  // Local UI state for an already configured gateway account. Do not send
  // wizard keystrokes (which can also toggle the default data-use checkbox).
  await write(path.join(cache, "onboarding.json"), {
    consumerOnboardingComplete: true, enterpriseOnboardingComplete: true, onboardingComplete: true,
  })

  const local = buildLocalEnv(home, env, credential)
  return { cwd, env: local, brain: path.join(cli, "brain") }
}

export class TuiWorkspace {
  #resume
  root
  scratch
  pidFile

  constructor(resume) {
    this.#resume = resume
  }

  async prepare(env, mcp, toolNames, agent = CUSTOM_AGENT, inheritCustomizations = false) {
    const agentName = normalizeAgentName(agent)
    if (this.#resume) this.root = this.#resume.directory
    else {
      sweep().catch(() => {})
      this.root = await fs.mkdtemp(path.join(os.tmpdir(), ROOT_PREFIX))
      await fs.writeFile(path.join(this.root, OWNER_FILE), JSON.stringify(OWNER), { mode: 0o600 })
    }
    return setupWorkspace(this.root, env, mcp, toolNames, agentName, inheritCustomizations)
  }

  async prepareLaunch() {
    // Files of this launch alone: its PID, startup log and staged images.
    this.scratch = path.join(this.root, "launch")
    await fs.rm(this.scratch, { force: true, recursive: true })
    await fs.mkdir(this.scratch, { mode: 0o700 })
    this.pidFile = path.join(this.scratch, "pty.pid")
    return { scratch: this.scratch, pidFile: this.pidFile, logFile: path.join(this.scratch, "agy.log") }
  }

  async cleanup(kept) {
    if (kept) {
      if (!kept.live && this.scratch) {
        await fs.rm(this.scratch, { force: true, recursive: true }).catch(() => {})
      }
    } else if (this.root) {
      await fs.rm(this.root, { force: true, recursive: true }).catch(() => {
        throw tuiError("could not clean up the private TUI directory")
      })
    }
  }
}
