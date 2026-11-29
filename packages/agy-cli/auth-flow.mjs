import fs from "node:fs"
import { childEnv } from "./platform.mjs"
import { createUsageReader } from "./usage.mjs"
import { forgetStoredSignIn, storedEmail } from "./signin.mjs"
import { LoginAttempt, startLogin } from "./login.mjs"
import { CODE_PROMPTS, TOKEN_PROMPTS, configuredLogin, nativeClient, oauthConfig, tokenLogin } from "./oauth.mjs"
import { accountsDir, dropHome, homeIdOfAuth, homeOf, inAccount, newHome, terminalCredential, writeTokenFile } from "./account.mjs"
import { importedAccounts, tokenFileText } from "./import.mjs"
import { AGY_MANUAL } from "./install.mjs"
import { findAgy, probeSignedIn } from "./model-catalog.mjs"

function reusableTerminalCredential() {
  const credential = terminalCredential(childEnv())
  if (!credential) return
  try {
    if (fs.statSync(credential.file).isFile()) return credential
  } catch {}
}

// A magpie that installs a plugin's CLI (auth.cli) installs agy before it
// gets here; an older one, or OpenCode, doesn't.
function noAgy() {
  return { type: "failed", error: `agy CLI not found. Update magpie and sign in again to have it installed, or install Antigravity CLI yourself: ${AGY_MANUAL}` }
}

// signedInAs is the sign-in's result, named by the Google account agy is
// signed in to when its keyring (or token file) says (magpie shows the
// account by it, not as "API key"). An account with a home of its own
// (account.mjs) keeps the home's name with it, and a key of its own, so
// two accounts whose email can't be read aren't taken for one.
async function signedInAs(homeId = "", key = homeId ? `agy:${homeId}` : "agy", { home } = {}) {
  const email = await storedEmail({ home })
  const metadata = { ...(email ? { email } : {}), ...(homeId ? { agyHome: homeId } : {}) }
  return { type: "success", key, ...(Object.keys(metadata).length ? { metadata } : {}) }
}

async function completeSignIn(agy, account, { signal, key } = {}) {
  signal?.throwIfAborted()
  forgetStoredSignIn({ dead: true })
  const probe = await probeSignedIn(agy, { signal })
  if (!probe.ok) throw new Error(`agy couldn't sign in: ${probe.why}`)
  signal?.throwIfAborted()
  return signedInAs(account.id, key)
}

// All login methods publish through the same account callback. A replay never
// removes a successful home, and a failed/cancelled verification removes only
// the new home. Imports below use the same writer and native verification.
function signInCallback(login, account, { signal, after } = {}) {
  let submitted = false
  return async (code, opts = {}) => {
    if (submitted) return { type: "failed", error: "this sign-in has already checked a code; start it again" }
    submitted = true
    return inAccount(account.home, async () => {
      const signals = [signal, opts.signal].filter(Boolean)
      const active = signals.length ? AbortSignal.any(signals) : undefined
      try {
        const done = await login.finish(code, { signal: active })
        if (done.error) throw new Error(done.error)
        const result = after ? await after(active) : done
        active?.throwIfAborted()
        return result
      } catch (error) {
        dropHome(account.home)
        forgetStoredSignIn()
        return { type: "failed", error: error.message }
      }
    })
  }
}

async function googleSignIn(agy, account, { signal, key } = {}) {
  const login = await inAccount(account.home, () => startLogin(agy, { signal, onFailure: () => dropHome(account.home) }))
  if (login.error) return { type: "failed", error: login.error }
  return {
    url: login.url,
    instructions: "Open the authorization link manually and sign in with Google, then paste the authorization code or complete callback URL here. The link expires after 15 minutes; starting another sign-in replaces it.",
    method: "code",
    callback: signInCallback(login, account, { signal, after: active => completeSignIn(agy, account, { signal: active, key }) }),
  }
}

async function oauthSignIn(inputs, { signal, tokens = false } = {}) {
  if (signal?.aborted) return { type: "failed", error: "the sign-in was cancelled" }
  const agy = findAgy()
  if (!agy) return noAgy()
  let account
  try {
    const config = oauthConfig(inputs)
    account = newHome()
    const complete = async (token, active) => inAccount(account.home, async () => {
      active.throwIfAborted()
      const adc = nativeClient(config) ? null : {
        type: "authorized_user", client_id: config.client_id, client_secret: config.client_secret,
        refresh_token: token.refresh, token_uri: config.token_uri,
      }
      writeTokenFile(account.home, tokenFileText(token), adc)
      return completeSignIn(agy, account, { signal: active })
    })
    const options = { signal, onFailure: () => dropHome(account.home), complete }
    let login
    if (tokens) {
      const attempt = new LoginAttempt(options)
      login = { url: "", finish: (_code, opts) => attempt.submit(async active => {
        const token = await tokenLogin(inputs, config, { signal: active })
        return complete(token, active)
      }, opts) }
    } else login = await configuredLogin(config, options)
    if (login.error) throw new Error(login.error)
    return {
      url: login.url,
      instructions: tokens ? "" : "Open the authorization link manually. Paste the complete callback URL to validate its state, or paste the authorization code from this attempt. No local listener is needed. The link expires after 15 minutes.",
      method: tokens ? "auto" : "code",
      callback: signInCallback(login, account, { signal }),
    }
  } catch (error) {
    if (account) dropHome(account.home)
    return { type: "failed", error: error.message }
  }
}

// homeOfEmail is the id of the account home already signed in to email
// ("" for agy's own sign-in), or null when none is.
async function homeOfEmail(email) {
  const want = email.toLowerCase()
  const credential = reusableTerminalCredential()
  if (credential?.home && (await storedEmail({ home: credential.home })).toLowerCase() === want) return ""
  let ids = []
  try { ids = fs.readdirSync(accountsDir()) } catch {}
  for (const id of ids) {
    const home = homeOf(id)
    if (home && (await storedEmail({ home })).toLowerCase() === want) return id
  }
  return null
}

// importSignIns brings in the accounts the texts hold (import.mjs): each
// one an account home of its own, whose token file is the sign-in, kept
// once agy lists the account's models with it. An account signed in here
// already is left as it is and named again, so it isn't added twice.
export async function importSignIns(texts, { signal } = {}) {
  const cancelled = () => ({ type: "failed", error: "the import was cancelled" })
  if (signal?.aborted) return cancelled()
  const accounts = importedAccounts(texts)
  if (!accounts.length) return { type: "failed", error: "no Antigravity sign-in was found in the imported data" }
  const agy = findAgy()
  if (!agy) return noAgy()
  const out = []
  const created = []
  try {
    for (const a of accounts) {
      if (signal?.aborted) return cancelled()
      const failed = (error) => ({ type: "failed", error, ...(a.email ? { accountId: a.email } : {}) })
      if (a.email) {
        const had = await homeOfEmail(a.email)
        if (signal?.aborted) return cancelled()
        if (had !== null) {
          out.push(await inAccount(homeOf(had), () => signedInAs(had)))
          continue
        }
      }
      let account
      try {
        account = newHome()
        created.push(account.home)
        writeTokenFile(account.home, tokenFileText(a))
      } catch (error) {
        if (account) dropHome(account.home)
        out.push(failed(`couldn't make a folder for the account: ${error.message}`))
        continue
      }
      out.push(await inAccount(account.home, async () => {
        try {
          return await completeSignIn(agy, account, { signal })
        } catch (error) {
          dropHome(account.home)
          return failed(`agy couldn't sign in with it: ${error.message}`)
        }
      }))
    }
    return signal?.aborted ? cancelled() : out
  } finally {
    // Magpie saves a batch only after import returns. On cancellation none
    // of this batch's new homes has a saved account, including earlier successes.
    if (signal?.aborted) for (const home of created) dropHome(home)
  }
}

// homeOfAuth is the home of the account a saved sign-in is, null for
// agy's own.
export async function homeOfAuth(getAuth) {
  let auth
  try { auth = typeof getAuth === "function" ? await getAuth() : getAuth } catch {}
  return homeOf(homeIdOfAuth(auth))
}

// One usage reader per account: each holds its own last report.
const usageReaders = new Map()
export function readUsageOf(home) {
  const key = home ?? ""
  let read = usageReaders.get(key)
  if (!read) usageReaders.set(key, (read = createUsageReader(findAgy)))
  return inAccount(home, () => read())
}

export function authMethods() {
  return [
    {
      // Reuse agy's current sign-in, or start native manual login in a
      // new home without changing the user's original credentials.
      type: "oauth",
      label: "Sign in with Google",
      labels: { zh: "使用 Google 登录", "zh-TW": "使用 Google 登入", ja: "Google でサインイン" },
      authorize: async (_inputs, { signal } = {}) => {
        if (signal?.aborted) return { type: "failed", error: "the sign-in was cancelled" }
        const agy = findAgy()
        if (!agy) return noAgy()
        try {
          // A keyring-only login can list models outside the isolated TUI,
          // but cannot be reused inside it. Sign in to a new home instead.
          const credential = reusableTerminalCredential()
          if (credential && (await probeSignedIn(agy, { signal, fileStorage: !credential.adc })).ok) {
            return { url: "", instructions: "", method: "auto", callback: () => signedInAs("", "agy", { home: credential.home }) }
          }
          signal?.throwIfAborted()
          return googleSignIn(agy, newHome(), { signal, key: "agy" })
        } catch (error) {
          return { type: "failed", error: error.message }
        }
      },
    },
    {
      // Another Google account beside the first: agy signs in to it in
      // a home of its own (account.mjs), so the one agy has stays.
      // Always a new sign-in, even while agy is signed in (the first
      // way, signed in already, ends at once with nothing changed:
      // Archivemylife on X, "Sign in again" did nothing).
      type: "oauth",
      label: "Add another Google account",
      labels: { zh: "添加另一个 Google 账号", "zh-TW": "新增另一個 Google 帳號", ja: "別の Google アカウントを追加" },
      authorize: async (_inputs, { signal } = {}) => {
        if (signal?.aborted) return { type: "failed", error: "the sign-in was cancelled" }
        const agy = findAgy()
        if (!agy) return noAgy()
        let account
        try {
          account = newHome()
        } catch (error) {
          return { type: "failed", error: `couldn't make a folder for the account: ${error.message}` }
        }
        return googleSignIn(agy, account, { signal })
      },
    },
    {
      type: "oauth",
      label: "OAuth configuration authorization login",
      labels: { zh: "OAuth 配置授权登录", "zh-TW": "OAuth 設定授權登入", ja: "OAuth 設定で認証" },
      prompts: CODE_PROMPTS,
      authorize: (inputs, options) => oauthSignIn(inputs, options),
    },
    {
      type: "oauth",
      label: "Sign in with OAuth tokens",
      labels: { zh: "填写 OAuth Token 登录", "zh-TW": "填寫 OAuth Token 登入", ja: "OAuth トークンでサインイン" },
      prompts: TOKEN_PROMPTS,
      authorize: (inputs, options) => oauthSignIn(inputs, { ...options, tokens: true }),
    },
  ]
}
