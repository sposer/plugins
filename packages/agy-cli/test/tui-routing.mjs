import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { baseBody, createBridgeKit, MESSAGES_URL, readSse } from "./testkit.mjs"
import { request } from "./tui-fixtures.mjs"
// Aggregate the split TUI suites under the existing agy-cli.test.mjs entry.
import "./tui-retention.mjs"
import "./tui-tool-return.mjs"
import "./tui-pending-handoff.mjs"
import "./tui-recovery-tools.mjs"

test("TUI sends text history and returns the native result to JSON and SSE clients", async t => {
  const prompts = []
  const kit = await createBridgeKit({
    runTui: async (_file, { prompt }) => {
      prompts.push(prompt)
      return { text: "lemon", inputTokens: 9, outputTokens: 2, cacheReadTokens: 7 }
    },
  })
  t.after(() => kit.dispose())
  const json = await kit.request({ ...request, stream: false })
  assert.equal(json.status, 200)
  const reply = await json.json()
  assert.deepEqual(reply.content, [{ type: "text", text: "lemon" }])
  assert.equal(reply.usage.cache_read_input_tokens, 7)
  const sse = await readSse(await kit.request(request))
  assert.deepEqual(sse.content, reply.content)
  assert.equal(sse.stopReason, "end_turn")
  assert.equal(sse.usage.output_tokens, 2)
  assert.equal(prompts.length, 2)
  assert.ok(prompts.every(prompt => prompt.includes("The test word is lemon.") &&
    prompt.includes("What is the test word?")))
})

test("control characters in the client history reach the native editor as visible text", async t => {
  const prompts = []
  const kit = await createBridgeKit({ runTui: async (_file, { prompt }) => { prompts.push(prompt); return { text: "red" } } })
  t.after(() => kit.dispose())
  const response = await kit.request({ ...request, stream: false, messages: [
    ...request.messages.slice(0, -1), { role: "user", content: "Which colour is \x1b[31mthis\x1b[0m?\x07\x7f" },
  ] })
  assert.equal(response.status, 200)
  assert.match(prompts[0], /Which colour is ␛\[31mthis␛\[0m\?␇␡/)
  assert.doesNotMatch(prompts[0], /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/)
})

test("the cached native catalog selects exact model IDs in the PTY command", async t => {
  const launches = []
  const kit = await createBridgeKit({ onTuiLaunch: args => launches.push(args) })
  t.after(() => kit.dispose())
  const models = [
    { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)", effort: "medium" },
    { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)", effort: "high" },
    { id: "gemini-4-argon-max", name: "Gemini 4 Argon (Max)", effort: "max" },
    { id: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)", effort: "medium" },
    { id: "gemini-4-carbon-xhigh", name: "Gemini 4 Carbon (Extra High)", effort: "xhigh" },
    { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)", effort: "medium" },
  ]
  const dir = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ version: 1, byAgy: {
    [kit.agyPath]: { at: Date.UTC(2026, 10, 4, 12), list: models },
  } }))

  for (const [model, effort, selected, flag, picked, thinking] of [
    ["agy-cli/gemini-4-argon[1m]", "medium", "gemini-4-argon-medium"],
    ["gemini-4-argon", undefined, "gemini-4-argon-high"],
    ["gemini-4-argon", "low", "gemini-4-argon-medium"],
    ["gemini-4-argon", "xhigh", "gemini-4-argon-max"],
    ["gemini-4-carbon", undefined, "gemini-4-carbon-xhigh"],
    ["gpt-oss-120b", "high", "gpt-oss-120b-medium"],
    ["gemini-4-argon-medium", "high", "gemini-4-argon-medium", undefined, "xhigh"],
    ["native-unlisted", "high", "native-unlisted", "high"],
    ["gemini-4-argon", undefined, "gemini-4-argon-max", undefined, "xhigh", { type: "enabled", budget_tokens: 7168 }],
    ["native-unlisted", undefined, "native-unlisted", "xhigh", "xhigh"],
    ["native-unlisted", "high", "native-unlisted", "high", "unknown"],
    ["gemini-4-argon", undefined, "gemini-4-argon-high", undefined, "xhigh", { type: "disabled" }],
  ]) {
    const label = `${model} with body ${effort ?? thinking?.type ?? "default"} and header ${picked ?? "absent"}`
    const previous = launches.length
    await kit.request({ ...request, model, reasoning_effort: effort, thinking },
      picked ? { headers: { "X-Magpie-Effort": picked } } : undefined)
    assert.equal(launches.length, previous + 1, label)
    const args = launches.at(-1)
    const command = args[args.indexOf("-c") + 1]
    // Read only the model-selection flags; shell quoting and unrelated flags are not the contract.
    const flags = [...command.matchAll(/(?:^|\s)['"]?(--(?:model|effort))(?=['"\s=]|$)['"]?(?:(?:\s+|=)['"]?([^\s'"]+))?/g)]
      .map(([, name, value]) => [name, value]).sort()
    const expected = [["--model", selected]]
    if (flag) expected.unshift(["--effort", flag])
    assert.deepEqual(flags, expected, label)
  }
  assert.deepEqual(kit.helpSpawns, [])
  assert.deepEqual(kit.modelsSpawns, [])
})

test("a failed native turn is returned without retry or fallback", async t => {
  const kit = await createBridgeKit({
    runTui: async () => { throw Object.assign(new Error("turn interrupted"), { statusCode: 504 }) },
  })
  t.after(() => kit.dispose())
  const response = await kit.request(request)
  assert.equal(response.status, 504)
  assert.equal(kit.tuiRuns.length, 1)
})

test("an unsupported host does not attempt another transport", async t => {
  const kit = await createBridgeKit({ platform: "win32" })
  t.after(() => kit.dispose())
  assert.equal((await kit.request(request)).status, 503)
  assert.equal(kit.tuiRuns.length, 0)
})

test("the native process limit rejects excess turns and cancellation releases a slot", async t => {
  let started
  const pending = new Promise(resolve => { started = resolve })
  const kit = await createBridgeKit({ env: { AGY_BRIDGE_MAX_PROCS: "1" },
    runTui: async (_file, { signal }) => {
      if (kit.tuiRuns.length > 1) return { text: "next turn completed" }
      started()
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
      throw Object.assign(new Error("turn cancelled"), { statusCode: 499 })
    },
  })
  t.after(() => kit.dispose())
  const controller = new AbortController()
  t.after(() => controller.abort())
  const turn = kit.fetch(new Request(MESSAGES_URL, { method: "POST", body: JSON.stringify(request), signal: controller.signal }))
  // Surface an early response rather than waiting forever if routing regresses.
  assert.equal(await Promise.race([pending.then(() => "started"), turn.then(response => response.status)]), "started")
  assert.equal((await kit.request(baseBody())).status, 503)
  assert.equal(kit.tuiRuns.length, 1)
  controller.abort()
  assert.equal((await turn).status, 499)
  assert.equal((await readSse(await kit.request(request))).stopReason, "end_turn")
  assert.equal(kit.tuiRuns.length, 2)
})
