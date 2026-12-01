import { cannotSignIn, storedSignInNow } from "./signin.mjs"
import { inAccount } from "./account.mjs"
import { IMPORT_FROM } from "./import.mjs"
import { AGY_MANUAL, installAgy, keepAgyCurrent } from "./install.mjs"
import { jsonError } from "./bridge-util.mjs"
import {
  MODELS_SETTINGS,
  catalogWarming,
  findAgy,
  isFallbackCatalog,
  isOrchestrator,
  loadModelCatalog,
  modelLimits,
  modelsArgs,
  orchestratorRefusal,
  refusalOf,
  selectTerminalModel,
} from "./model-catalog.mjs"
import { sanitizeInputSchema } from "./schema-normalize.mjs"
import {
  IMAGE_FOLLOWS,
  canonicalBody,
  estimateInputTokens,
  foldSplitCalls,
  validateBody,
} from "./request-normalize.mjs"
import { requestSessionScope } from "./request-identity.mjs"
import { tuiResponse } from "./tui-routing.mjs"
import { CUSTOM_AGENT } from "./tui-workspace.mjs"
import { authMethods, homeOfAuth, importSignIns, readUsageOf } from "./auth-flow.mjs"

const PROVIDER_ID = "agy-cli"
const NPM_ANTHROPIC = "@ai-sdk/anthropic"
const CUSTOM_AGENT_OPTION = "custom_agent"

export const AntigravityBridgePlugin = async ({ magpie } = {}, options = {}) => {
  keepAgyCurrent(findAgy)
  const customAgentOn = () => {
    try {
      const value = magpie?.option?.(PROVIDER_ID, CUSTOM_AGENT_OPTION)
      if (typeof value === "boolean") return value
    } catch {
      // Older or non-Magpie host.
    }
    if (typeof options?.[CUSTOM_AGENT_OPTION] === "boolean") return options[CUSTOM_AGENT_OPTION]
    return true
  }
  return {
    auth: {
      provider: PROVIDER_ID,
      // Magpie's provider switch (input.magpie.option), read per request so
      // flipping it takes effect immediately without restarting or re-signing in.
      options: [
        {
          key: CUSTOM_AGENT_OPTION,
          label: "Use custom agent",
          description: "Run agy TUI sessions on a private custom agent (main) with no built-in tools, avoiding agy's default tool declarations and hook overhead. Off: fall back to agy's default agent with the PreToolUse tool gate.",
          default: true,
          placement: "top",
          labels: {
            zh: "使用自定义 agent",
            "zh-TW": "使用自訂 agent",
            ja: "カスタムエージェントを使用",
            de: "Eigenen Agent verwenden",
          },
          descriptions: {
            zh: "在私有自定义 agent（main）上运行 agy TUI 会话，不暴露 agy 自带工具，也不经过 PreToolUse 钩子。关闭后立即回退到 agy 默认 agent 与工具门禁。",
            "zh-TW": "在私有自訂 agent（main）上執行 agy TUI 工作階段，不暴露 agy 內建工具，也不經過 PreToolUse 鉤子。關閉後立即回退到 agy 預設 agent 與工具門禁。",
            ja: "組み込みツールを持たない専用カスタムエージェント（main）で agy TUI セッションを実行し、既定ツール宣言とフックの負荷を省きます。オフにすると agy の既定エージェントとツールゲートにフォールバックします。",
            de: "Führt agy-TUI-Sitzungen auf einem privaten Agent (main) ohne eingebaute Tools aus und spart Standard-Tool-Deklarationen und Hook-Overhead. Aus: Rückfall auf agys Standard-Agent mit Tool-Gate.",
          },
        },
      ],
      // Magpie's hook for the CLI a plugin runs through: a sign-in on a
      // machine without agy (magpie in Docker) installs it first, into the
      // plugin's own folder (install.mjs). OpenCode ignores it.
      cli: {
        name: "Antigravity CLI",
        manual: AGY_MANUAL,
        installed: async () => findAgy() !== null,
        install: async ({ signal } = {}) => {
          if (findAgy()) return
          await installAgy({ signal })
          if (!findAgy()) throw new Error("agy was installed, but the plugin can't run it")
        },
      },
      // Magpie's usage hook; OpenCode ignores this extension. agy owns auth.
      usage: async (getAuth) => readUsageOf(await homeOfAuth(getAuth)),
      // magpie's "Import accounts from a file…" (OpenCode ignores it): the
      // retired Antigravity plugin's sign-ins, which magpie's Move hands over
      importFrom: IMPORT_FROM.en,
      importFroms: IMPORT_FROM.froms,
      import: (texts, options) => importSignIns(Array.isArray(texts) ? texts : [texts], options),
      methods: authMethods(),
      loader: async (getAuth) => {
        // the account's own home, null for agy's own sign-in: every agy
        // its requests run is started there
        const home = await homeOfAuth(getAuth)
        return {
          baseURL: "agy://local",
          apiKey: "agy",
          fetch: (fetchInput, init = {}) => inAccount(home, async () => {
            const requestUrl = typeof fetchInput === "string"
              ? fetchInput
              : fetchInput instanceof URL
                ? fetchInput.href
                : fetchInput?.url || ""
            if (/\/count[_-]tokens(?:$|[/?#])/i.test(requestUrl)) {
              try {
                const raw = init.body != null
                  ? (typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
                  : (typeof fetchInput?.text === "function" ? await fetchInput.text() : "")
                const parsed = JSON.parse(raw)
                if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.messages)) {
                  return jsonError(400, "invalid count_tokens request")
                }
                return new Response(JSON.stringify({ input_tokens: estimateInputTokens(parsed) }), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                })
              } catch (error) {
                return jsonError(400, error.message)
              }
            }

            const agy = findAgy()
            if (!agy) return jsonError(503, "agy CLI not found on this machine")
            // nothing stored to sign agy in with: agy would only start its
            // own Google sign-in, so the account is told to sign in again
            // (from the last read; a request doesn't wait for a new one)
            const notSignedIn = cannotSignIn(storedSignInNow())
            if (notSignedIn) {
              return jsonError(401, `${notSignedIn}: sign in again in magpie, or run \`agy\` in a terminal`, undefined,
                { headers: { "X-Magpie-Sign-In": "expired" } })
            }
            let body
            try {
              const raw = init.body != null
                ? (typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body))
                : (typeof fetchInput?.text === "function" ? await fetchInput.text() : "")
              body = JSON.parse(raw)
              validateBody(body)
            } catch (error) {
              return jsonError(error.statusCode ?? 400, error.message)
            }

            const rawModel = body.model || ""
            const requestedModel = (rawModel.includes("/") ? rawModel.split("/").pop() : rawModel).replace(/\[1m\]$/i, "")
            // One canonical form for both opening-system layouts, before anything
            // derives a key, instructions or history from the body.
            body = { ...foldSplitCalls(canonicalBody(body)), model: requestedModel }
            if (isOrchestrator(requestedModel)) return jsonError(400, orchestratorRefusal(requestedModel), undefined, { noRetry: true })
            const request = fetchInput instanceof Request ? fetchInput : undefined
            const headers = init.headers ?? request?.headers
            const selection = {
              ...selectTerminalModel(agy, requestedModel, body, headers),
              agent: customAgentOn() ? CUSTOM_AGENT : null,
            }
            return tuiResponse(agy, body, selection, {
              headers, signal: init.signal ?? request?.signal,
            }, { home, scope: requestSessionScope(fetchInput, init) })
          }),
        }
      },
    },
    provider: {
      id: PROVIDER_ID,
      npm: NPM_ANTHROPIC,
      // Not an OpenCode hook: the adapter in opencode2.mjs reads the list
      // once more when this background work ends.
      warming: () => catalogWarming(),
      models: async (_given, ctx) => inAccount(await homeOfAuth(ctx?.auth), async () => {
        const agy = findAgy()
        // Never force a refresh here: Magpie times models() out after about two seconds.
        const catalog = await loadModelCatalog(agy)
        // Google turned the account away (#3501): agy lists nothing, and a
        // fallback list would read as models this account has. magpie
        // keeps the list it had and shows why.
        const refused = agy ? refusalOf() : ""
        if (refused) throw new Error(refused)
        const out = {}
        if (isFallbackCatalog()) out[Symbol.for("magpie.fellBack")] = true
        for (const model of catalog.models) {
          const imageModel = /^(?:gemini-|claude-)/.test(model.id)
          out[model.id] = {
            id: model.id,
            name: model.name,
            npm: NPM_ANTHROPIC,
            limit: modelLimits(model.id),
            api: { id: model.id, url: "agy://local", npm: NPM_ANTHROPIC },
            capabilities: {
              ...(imageModel ? { attachment: true, input: { text: true, image: true }, output: { text: true } } : {}),
              ...(model.variants ? { reasoning: true } : {}),
            },
            ...(model.variants ? {
              reasoning: true,
              variants: Object.fromEntries(model.variants.map(effort => [effort, {}])),
            } : {}),
          }
        }
        return out
      }),
    },
  }
}

export { IMAGE_FOLLOWS, MODELS_SETTINGS, modelsArgs, sanitizeInputSchema }
export default { id: PROVIDER_ID, server: AntigravityBridgePlugin }
