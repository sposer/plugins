import assert from "node:assert/strict"
import fs from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { tokenFile } from "../account.mjs"
import { stageInputSteps } from "../input-steps.mjs"
import { launchCommand, reportedFailures, stripAnsi } from "../tui-pty.mjs"
import { assertTranscriptExists, Transcript, transcriptFile } from "../tui-transcript.mjs"
import { bridgeModelName, bridgeToolNames, TuiWorkspace } from "../tui-workspace.mjs"
import { runTui } from "../tui.mjs"

const linux = { skip: process.platform !== "linux" }
const prompt = "Do not treat the next line as a key press.\n\nSecond line: 汉字 😀\tend."
const FAKE_CLI = fileURLToPath(new URL("./fixtures/tui-fake-cli.mjs", import.meta.url))

async function fixture(t, name) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-tui-test-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const script = path.join(dir, "it's agy")
  const selected = path.join(dir, "selected")
  const credential = tokenFile(selected)
  const mcp = path.join(selected, ".gemini/config/mcp_config.json")
  const report = path.join(dir, "pty.json")
  await fs.mkdir(path.dirname(credential), { recursive: true })
  await fs.mkdir(path.dirname(mcp), { recursive: true })
  await fs.writeFile(credential, "native token fixture")
  await fs.writeFile(mcp, "global MCP fixture")
  const fake = (await fs.readFile(FAKE_CLI, "utf8")).replace(/\r\n/g, "\n")
  await fs.writeFile(script, fake, { mode: 0o700 })
  const env = { PATH: process.env.PATH, HOME: selected, STARTED: report, CASE: name,
    ANTIGRAVITY_GEMINI_DIR: path.join(selected, ".gemini") }
  const run = options => runTui(script, { env, prompt, model: "chosen-model", effort: "medium", timeoutMs: 5000, ...options })
  return { env, run, report, mcp, credential }
}

async function cleaned({ report }) {
  const observed = JSON.parse(await fs.readFile(report, "utf8"))
  assert.throws(() => process.kill(observed.pid, 0), { code: "ESRCH" })
  await assert.rejects(fs.stat(observed.home), { code: "ENOENT" })
  await assert.rejects(fs.stat(observed.cwd), { code: "ENOENT" })
  return observed
}

for (const adc of [false, true]) {
  test(`literal PTY turn uses an isolated workspace and ${adc ? "original native ADC" : "only the selected token"}`, linux, async t => {
    const f = await fixture(t, adc ? "expanded-tabs" : "success")
    if (adc) Object.assign(f.env, { AGY_ADC_AUTH: "true", GOOGLE_APPLICATION_CREDENTIALS: `${f.credential}.adc`,
      AGY_CLI_DISABLE_AUTO_UPDATE: "false" })
    assert.deepEqual(await f.run(), {
      text: "verified reply", thinking: "verified thinking", inputTokens: 9, outputTokens: 2, cacheReadTokens: 7,
    })
    const observed = await cleaned(f)
    assert.equal(observed.tty, true)
    // Custom agent `main` is the default: no AGY built-in tools or hook overhead.
    assert.deepEqual(observed.argv, ["--model", "chosen-model", "--log-file", "/dev/null", "--agent", "main", "--effort", "medium"])
    assert.match(observed.agent, /^---\nname: main\n[\s\S]*\ntools: \[\]\ninheritMcp: true\ninheritCustomizations: false\nexcludeDefaultComponents: true\n---\n/)
    assert.equal(observed.rules, false)
    assert.equal(observed.skills, false)
    assert.equal(observed.hook, null)
    assert.notEqual(observed.home, f.env.HOME)
    assert.equal(observed.token, adc ? null : "native token fixture")
    assert.equal(observed.adc, f.env.GOOGLE_APPLICATION_CREDENTIALS ?? null)
    assert.equal(observed.globalMcp, false)
    assert.equal(observed.configOverride, null)
    assert.equal(observed.autoUpdate, adc ? "false" : "true")
    assert.equal(observed.settings.strictMode, true)
    assert.deepEqual(observed.settings.trustedWorkspaces, [observed.cwd])
    assert.deepEqual(observed.settings.permissions.allow, [])
    assert.deepEqual(new Set(observed.settings.permissions.deny), new Set([
      "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "command(*)", "unsandboxed(*)", "mcp(*)",
    ]))
    assert.equal(await fs.readFile(f.mcp, "utf8"), "global MCP fixture")
    assert.equal(await fs.readFile(f.credential, "utf8"), "native token fixture")
  })
}

for (const [name, statusCode] of [["error", 401], ["tool", 502], ["cancelled", 502], ["wrong", 502], ["no-final", 504]]) {
  test(`TUI turn rejects ${name} and cleans up`, linux, async t => {
    const f = await fixture(t, name)
    await assert.rejects(f.run({ timeoutMs: name === "no-final" ? 650 : 5000 }), err => {
      assert.equal(err.statusCode, statusCode)
      assert.doesNotMatch(err.message, /private |another turn/)
      return true
    })
    await cleaned(f)
  })
}

test("a default-agent fallback turn writes AGENTS.md, skill exclusions, and a PreToolUse hook", linux, async t => {
  const f = await fixture(t, "success")
  assert.equal((await f.run({ agent: null })).text, "verified reply")
  const textObserved = await cleaned(f)
  assert.deepEqual(textObserved.argv, ["--model", "chosen-model", "--log-file", "/dev/null", "--effort", "medium"])
  assert.equal(textObserved.agent, null)
  assert.equal(textObserved.rules, true)
  assert.equal(textObserved.skills, true)
  assert.deepEqual(textObserved.hook, { run_command: "deny", invoke_subagent: "deny", mcp_bridge_echo: "deny" })

  const fBridge = await fixture(t, "success")
  assert.equal((await fBridge.run({ agent: null, mcp: { tools: [{ name: "echo" }], port: 1, token: "fixture" } })).text, "verified reply")
  const bridgeObserved = await cleaned(fBridge)
  assert.deepEqual(bridgeObserved.argv.slice(0, 3), ["--model", "chosen-model", "--log-file"])
  assert.equal(bridgeObserved.argv[3], path.join(path.dirname(bridgeObserved.cwd), "launch", "agy.log"))
  assert.deepEqual(bridgeObserved.argv.slice(4), ["--effort", "medium"])
  assert.equal(bridgeObserved.agent, null)
  assert.deepEqual(bridgeObserved.hook, { run_command: "deny", invoke_subagent: "deny", mcp_bridge_echo: "allow" })
})

test("calls of AGY's own tools that AGY refused before they ran do not end the turn", linux, async t => {
  const f = await fixture(t, "refused")
  const progress = []
  assert.deepEqual(await f.run({ agent: null, observer: { progress: usage => progress.push(usage) } }), {
    text: "verified reply", thinking: "verified thinking", inputTokens: 9, outputTokens: 2, cacheReadTokens: 7,
  })
  assert.equal(progress.at(-1).toolCalls, 0)
  await cleaned(f)
})

test("a kept conversation outlives its launch and takes the next prompt in a new one", linux, async t => {
  const f = await fixture(t, "success")
  const first = await f.run({ keep: true })
  const { conversation } = first
  t.after(() => fs.rm(conversation.directory, { recursive: true, force: true }))
  assert.equal(first.text, "verified reply")
  assert.equal(conversation.inputs, 1)
  const kept = JSON.parse(await fs.readFile(f.report, "utf8"))
  assert.throws(() => process.kill(kept.pid, 0), { code: "ESRCH" })
  assert.equal(path.dirname(kept.cwd), conversation.directory)
  await fs.stat(kept.home)
  // Only that launch's own files, its PID and staged images, are gone.
  await assert.rejects(fs.stat(path.join(conversation.directory, "launch")), { code: "ENOENT" })
  const next = await f.run({ keep: true, resume: conversation, prompt: "Next turn." })
  assert.equal(next.text, "verified reply")
  assert.deepEqual(next.conversation, { ...conversation, inputs: 2 })
  const resumed = JSON.parse(await fs.readFile(f.report, "utf8"))
  assert.deepEqual(resumed.argv, ["--model", "chosen-model", "--log-file", "/dev/null",
    "--conversation", conversation.id, "--agent", "main", "--effort", "medium"])
  assert.equal(resumed.cwd, kept.cwd)
  // Without its transcript AGY would start another conversation: the turn fails and the directory goes.
  await fs.rm(path.join(kept.home, ".gemini/antigravity-cli/brain"), { recursive: true })
  await assert.rejects(f.run({ resume: next.conversation }), { statusCode: 502 })
  await assert.rejects(fs.stat(conversation.directory), { code: "ENOENT" })
})

test("a recorded request lacking only the non-ASCII characters AGY drops still matches the turn", linux, async t => {
  const f = await fixture(t, "dropped")
  const text = "zero\u200bwidth \u2060joiner family 👨\u200d👩 private\ue000 soft\u00adhyphen\ufeff end"
  assert.equal((await f.run({ prompt: text })).text, "verified reply")
  await cleaned(f)
})

test("a request AGY cut and marked truncated is located without echoing either text", linux, async t => {
  const f = await fixture(t, "truncated")
  await assert.rejects(f.run(), err => {
    assert.equal(err.statusCode, 502)
    // "<USER_REQUEST>\n" and the 20 characters AGY kept.
    assert.equal(err.transcript.at, 35)
    assert.doesNotMatch(JSON.stringify(err.transcript), /treat|truncated/)
    return true
  })
  await cleaned(f)
})

test("each new transcript row restarts the progress bound and adds its step's tokens", linux, async t => {
  const f = await fixture(t, "steps")
  const phases = []
  const progress = []
  const observer = { phase: name => phases.push(name), progress: usage => progress.push(usage) }
  // Four rows 250 ms apart outlast a 600 ms bound that each gap stays within.
  assert.deepEqual(await f.run({ timeoutMs: 600, observer }), {
    text: "verified reply", thinking: "verified thinking", inputTokens: 24, outputTokens: 5, cacheReadTokens: 16,
  })
  assert.deepEqual(phases, ["ready", "submitted"])
  assert.deepEqual(progress.at(-1), { inputTokens: 24, outputTokens: 5, cacheReadTokens: 16, steps: 4, toolCalls: 0 })
  await cleaned(f)
})

test("time spent waiting for a client tool result is not a lack of progress", linux, async t => {
  const f = await fixture(t, "late")
  assert.equal((await f.run({ timeoutMs: 500, observer: { waiting: () => true } })).text, "verified reply")
  await cleaned(f)
  await assert.rejects(f.run({ timeoutMs: 500 }), err => {
    assert.equal(err.statusCode, 504)
    assert.equal(err.phase, "turn")
    return true
  })
  await cleaned(f)
})

test("the startup device-attributes query is answered before the prompt", linux, async t => {
  const f = await fixture(t, "device-query")
  assert.equal((await f.run()).text, "verified reply")
  await cleaned(f)
})

test("TUI abort kills a live PTY even when it ignores TERM", linux, async t => {
  const f = await fixture(t, "wait-ready")
  const abort = new AbortController()
  const pending = assert.rejects(f.run({ signal: abort.signal }), { name: "AbortError", statusCode: 499 })
  for (let i = 0; i < 100; i++) {
    if (await fs.stat(f.report).catch(() => null)) break
    await delay(20)
  }
  abort.abort(new Error("private abort reason"))
  await pending
  await cleaned(f)
})

test("terminal control sequences and native command entrypoints are not accepted as text", linux, async t => {
  const f = await fixture(t, "success")
  for (const input of ["foo\x1b[201~\r/exit", "/quit", "!echo test"]) {
    await assert.rejects(f.run({ prompt: input }), { statusCode: 400 })
  }
  await assert.rejects(fs.stat(f.report), { code: "ENOENT" })
})

// Optional real CLI test. Run with AGY_TUI_TEST_BIN=/absolute/path/to/antigravity
// in a Linux container with --network none. Only its loopback fake endpoint is
// used; the wrapper selects the API-key test provider, not a gateway account.
const realBin = process.env.AGY_TUI_TEST_BIN
const shellQuote = value => `'${value.replaceAll("'", "'\\''")}'`
test("real Antigravity PTY carries images, resumes the original turn after a client tool result and continues its conversation", {
  skip: !realBin || linux.skip, timeout: 90_000,
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-tui-real-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const model = "gemini-3-pro"
  const marker = path.join(dir, "private-file.txt")
  await fs.writeFile(marker, "do-not-read-private-reference")
  const nativePrompt = `${prompt}\nLiteral reference: @${marker}\n${"sample payload ".repeat(1600)}finish.`
  const requests = []
  const witness = path.join(dir, "tool-ran")
  const tool = { name: "echo", description: "Return the fixture client result", inputSchema: {
    type: "object", properties: { value: { type: "string" } }, required: ["value"],
  } }
  const functionName = "mcp_bridge_echo"
  const argumentsFromModel = { value: "fixture argument" }
  const toolResult = "client-returned witness"
  // No permission covers a question to the terminal user; unanswered, it would hold the PTY.
  const question = { functionCall: { name: "ask_question", args: { questions: [{ options: ["red", "blue"], question: "Which one?" }] } } }
  // The calls the session's hook (default-agent.mjs) refused, as AGY told the model.
  const refused = request => request.contents.flatMap(turn => turn.parts)
    .filter(part => JSON.stringify(part.functionResponse?.response ?? "").includes("denied by pre-tool hook"))
    .map(part => part.functionResponse.name).sort()
  let mode = "text"
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString("utf8")
    if (req.url.includes(`/models/${model}:`)) {
      requests.push(body)
      if (mode === "auth" || mode === "failure") {
        const status = mode === "auth" ? 401 : 500
        res.writeHead(status, { "Content-Type": "application/json" })
        return res.end(JSON.stringify({ error: { code: status, status: status === 401 ? "UNAUTHENTICATED" : "INTERNAL", message: "fixture detail" } }))
      }
    }
    const main = req.url.includes(`/models/${model}:`)
    let parts = [{ text: "thinking fixture", thought: true }, { text: "native pure reply" }]
    if (main && !body.includes('"functionResponse"')) {
      if (mode === "tool") parts = [{ text: "not a final reply" }, { functionCall: { name: "run_command",
        args: { CommandLine: `touch ${witness}`, toolSummary: "Create a test witness", WaitMsBeforeAsync: 500 } } }, question]
      if (mode === "bridge") parts = [{ text: "thinking before tool", thought: true },
        { text: "not a final reply" }, { functionCall: { name: functionName,
          args: { ...argumentsFromModel, toolSummary: "Call the bridge fixture" } } }]
    }
    const reply = { candidates: [{ content: { parts, role: "model" }, finishReason: "STOP", index: 0 }], modelVersion: model,
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 5, cachedContentTokenCount: 2, totalTokenCount: 9 } }
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    if (main && mode === "silent") {
      res.flushHeaders()
      await delay(4000)
      if (res.destroyed) return
    }
    if (main && mode === "reasoning") {
      // One planner spans two silence windows without completing a transcript row.
      for (let i = 0; i < 14; i++) {
        if (res.destroyed) return
        const thought = { text: `step ${i} `, thought: true }
        const chunk = { candidates: [{ content: { parts: [thought], role: "model" }, index: 0 }], modelVersion: model }
        res.write(`data: ${JSON.stringify(chunk)}\n\n`)
        await delay(400)
      }
    }
    if (main && mode === "bridge" && parts.some(part => part.functionCall)) {
      // AGY records thoughts preceding a function call when the upstream writes them first.
      const chunk = { candidates: [{ content: { parts: [parts.shift()], role: "model" }, index: 0 }], modelVersion: model }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
      await delay(200)
    }
    res.end(`data: ${JSON.stringify(reply)}\n\n`)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const wrapper = path.join(dir, "agy fixture")
  const settings = { modelProvider: "gemini", customModelsConfig: { customModels: {
    [model]: { apiProvider: "gemini", modelName: model },
  } } }
  await fs.writeFile(wrapper, `#!/bin/sh\nexec ${shellQuote(realBin)} --settings ${shellQuote(JSON.stringify(settings))} "$@"\n`, { mode: 0o700 })
  const env = { PATH: process.env.PATH, AGY_CLI_DISABLE_AUTO_UPDATE: "true", GEMINI_API_KEY: "fixture-only",
    GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${server.address().port}` }
  const run = (prompt, options) => runTui(wrapper, { model, prompt, env, timeoutMs: 15_000, ...options })
  assert.deepEqual(await run(nativePrompt), {
    text: "native pure reply", thinking: "thinking fixture", inputTokens: 2, outputTokens: 5, cacheReadTokens: 2,
  })
  const modelText = requests.flatMap(body => JSON.parse(body).contents.flatMap(turn => turn.parts.map(part => part.text ?? "")))
  assert.ok(modelText.some(text => text.startsWith(`<USER_REQUEST>\n${nativePrompt}\n</USER_REQUEST>`)))
  assert.ok(modelText.every(text => !text.includes("do-not-read-private-reference")))
  mode = "reasoning"
  const long = await run(prompt, { timeoutMs: 2500 })
  assert.equal(long.text, "native pure reply")
  assert.equal(long.outputTokens, 5)
  mode = "silent"
  await assert.rejects(run(prompt, { timeoutMs: 2500 }), { statusCode: 504, phase: "turn" })
  mode = "auth"
  await assert.rejects(run(prompt), { statusCode: 401 })
  mode = "failure"
  let retained
  t.after(() => retained && fs.rm(retained.directory, { recursive: true, force: true }))
  for (const text of ["First denied request.", "Second denied request."]) {
    await assert.rejects(run(text, { keep: true, resume: retained }), error => {
      assert.equal(error.statusCode, 500, `${text}: ${error.phase} ${JSON.stringify(error.nativeError)}`)
      assert.equal(error.phase, "turn")
      if (retained) assert.equal(error.conversation.id, retained.id)
      retained = error.conversation
      return true
    })
  }
  assert.equal(retained.inputs, 2)
  mode = "text"
  requests.length = 0
  assert.equal((await run("Recover both denied requests.", { resume: retained })).text, "native pure reply")
  assert.equal(requests.length, 1)
  assert.equal(requests[0].split("First denied request.").length, 2)
  assert.equal(requests[0].split("Second denied request.").length, 2)
  // Default-agent fallback offers AGY's own tools; the hook refuses each call before it runs and the model goes on.
  mode = "tool"
  requests.length = 0
  assert.equal((await run(prompt, { agent: null })).text, "native pure reply")
  await assert.rejects(fs.stat(witness), { code: "ENOENT" })
  assert.deepEqual(refused(JSON.parse(requests.at(-1))), ["ask_question", "run_command"])

  // TMPDIR holds the conversation the bridge keeps, so it goes with dir.
  const fixtureEnv = { ...env, HOME: dir, TMPDIR: dir, AGY_PATH: wrapper, AGY_BRIDGE_STORED_SIGNIN: "skip",
    AGY_BRIDGE_TURN_TIMEOUT_MS: "15000" }
  const original = Object.fromEntries(Object.keys(fixtureEnv).map(name => [name, process.env[name]]))
  Object.assign(process.env, fixtureEnv)
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  const { AntigravityBridgePlugin } = await import("../index.mjs")
  const { coolLeastRecentlyUsedHot } = await import("../kept-conversations.mjs")
  t.after(async () => { while (await coolLeastRecentlyUsedHot()) { /* release fixture PTYs */ } })
  const auth = await (await AntigravityBridgePlugin()).auth.loader()
  const request = body => auth.fetch("agy://local/v1/messages", { method: "POST", body: JSON.stringify(body) })
  mode = "bridge"
  requests.length = 0
  const imageData = [
    "iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAADklEQVR4nGPQQAUMBPgAqPAHCQ3QRlkAAAAASUVORK5CYII=",
    "iVBORw0KGgoAAAANSUhEUgAAAAUAAAADCAIAAADUVFKvAAAADklEQVR4nGOIQgUMBPgAe+8P00Yc6f0AAAAASUVORK5CYII=",
  ]
  const image = data => ({ type: "image", source: { type: "base64", media_type: "image/png", data } })
  const initial = { model, stream: false, max_tokens: 256, tools: [
    { name: tool.name, description: tool.description, input_schema: tool.inputSchema },
  ], messages: [{ role: "user", content: [
    { type: "text", text: prompt + "\n" }, image(imageData[0]),
    { type: "text", text: " then " }, image(imageData[1]),
  ] }] }
  const first = await request(initial)
  assert.equal(first.status, 200)
  assert.equal(first.headers.get("X-Magpie-Agy-Mode"), "tui")
  const reply = await first.json()
  assert.equal(reply.stop_reason, "tool_use")
  assert.deepEqual(reply.content.map(({ id, signature, ...block }) => block), [
    { type: "thinking", thinking: "thinking before tool" },
    { type: "tool_use", name: tool.name, input: argumentsFromModel },
  ])
  await delay(350)
  assert.equal(requests.length, 1)
  const withResult = { ...initial, messages: [
    ...initial.messages, { role: "assistant", content: reply.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: reply.content.at(-1).id, content: toolResult }] },
  ] }
  const followup = await request(withResult)
  assert.equal(followup.status, 200)
  assert.equal(followup.headers.get("X-Magpie-Agy-Mode"), "tui")
  const finished = await followup.json()
  assert.equal(finished.stop_reason, "end_turn")
  assert.equal(finished.content.find(block => block.type === "text")?.text, "native pure reply")
  assert.equal(requests.length, 2)
  const [opening, continuation] = requests.map(body => JSON.parse(body))
  const names = opening.tools.flatMap(group => group.functionDeclarations ?? []).map(definition => definition.name)
  assert.ok(names.includes(functionName))
  assert.ok(!names.includes("run_command"))
  const nativeParts = continuation.contents.flatMap(turn => turn.parts)
  assert.equal(nativeParts.filter(part => part.text?.startsWith("<USER_REQUEST>\nDo not treat") &&
    part.text.includes("[Image 1 is attached] then [Image 2 is attached]")).length, 1)
  const openedImages = opening.contents.flatMap(turn => turn.parts).filter(part => part.inlineData)
  assert.deepEqual(openedImages.map(part => part.inlineData), imageData.map(data => ({ mimeType: "image/png", data })))
  const calls = nativeParts.flatMap(part => part.functionCall ? [part.functionCall] : [])
  const responses = nativeParts.flatMap(part => part.functionResponse ? [part.functionResponse] : [])
  assert.equal(calls.length, 1)
  assert.equal(responses.length, 1)
  assert.equal(responses[0].name, functionName)
  assert.equal(responses[0].id, calls[0].id)
  assert.ok(responses[0].response.output.includes(toolResult))

  // The next prompt continues the completed turn's native conversation alone.
  const next = await request({ ...withResult, messages: [...withResult.messages,
    { role: "assistant", content: finished.content }, { role: "user", content: "Second request." },
  ] })
  assert.equal(next.status, 200)
  assert.equal((await next.json()).content.find(block => block.type === "text")?.text, "native pure reply")
  assert.equal(requests.length, 3)
  const resumedText = JSON.parse(requests[2]).contents.flatMap(turn => turn.parts.map(part => part.text ?? ""))
  assert.equal(resumedText.filter(text => text.startsWith("<USER_REQUEST>\nDo not treat")).length, 1)
  assert.ok(resumedText.some(text => text.startsWith("<USER_REQUEST>\nSecond request.\n</USER_REQUEST>")))
  assert.ok(resumedText.every(text => !text.includes("<conversation_history>")))

  // A failed client tool is a tool response, not a failed native turn.
  requests.length = 0
  const errOpening = { ...initial, messages: [{ role: "user", content: "Try a tool that fails." }] }
  const errReply = await (await request(errOpening)).json()
  assert.equal(errReply.stop_reason, "tool_use")
  const errFinish = await request({ ...errOpening, messages: [...errOpening.messages,
    { role: "assistant", content: errReply.content },
    { role: "user", content: [{ type: "tool_result", tool_use_id: errReply.content.at(-1).id,
      is_error: true, content: "fixture tool reported an error" }] },
  ] })
  assert.equal(errFinish.status, 200)
  assert.equal((await errFinish.json()).stop_reason, "end_turn")
  assert.equal(requests.length, 2)

  mode = "text"
  requests.length = 0
  const chunk = "abcdefghij 甲乙丙丁 😀\n"
  const largeLines = Math.ceil(415_371 / Buffer.byteLength(chunk))
  const large = chunk.repeat(largeLines)
  const largeRequest = { ...initial, messages: [{ role: "user", content: large }] }
  const largeResponse = await request(largeRequest)
  assert.equal(largeResponse.status, 200)
  const largeReply = await largeResponse.json()
  assert.equal(largeReply.content.find(block => block.type === "text")?.text, "native pure reply")
  assert.equal(requests.length, 1)
  assert.ok(!requests[0].includes("<prompt_batch"))
  const extractUserRequests = raw => JSON.parse(raw).contents
    .filter(turn => turn.role === "user")
    .flatMap(turn => turn.parts)
    .flatMap(part => Array.from((part.text ?? "").matchAll(/<USER_REQUEST>\n([\s\S]*?)\n<\/USER_REQUEST>/g), match => match[1]))
  const largeUserRequests = extractUserRequests(requests[0])
  assert.ok(largeUserRequests.length >= 4)
  assert.ok(!largeUserRequests[0].includes("abcdefghij"))
  assert.equal(largeUserRequests.slice(1).join("").split(large.trimEnd()).length, 2)

  // Changing tools forces a cold disk resume (--conversation); the payload stays once.
  const largeFollowup = await request({
    ...largeRequest,
    tools: [],
    messages: [
      ...largeRequest.messages,
      { role: "assistant", content: largeReply.content },
      { role: "user", content: "After disk resume." },
    ],
  })
  assert.equal(largeFollowup.status, 200)
  assert.equal((await largeFollowup.json()).content.find(block => block.type === "text")?.text, "native pure reply")
  assert.equal(requests.length, 2)
  const resumedLargeRequests = extractUserRequests(requests[1])
  assert.equal(resumedLargeRequests.length, largeUserRequests.length + 1)
  assert.ok(!resumedLargeRequests[0].includes("abcdefghij"))
  assert.equal(resumedLargeRequests.slice(1, -1).join("").split(large.trimEnd()).length, 2)
  assert.equal(resumedLargeRequests.at(-1), "After disk resume.")
  const allResumedText = JSON.parse(requests[1]).contents.flatMap(turn => turn.parts.map(part => part.text ?? "")).join("")
  assert.equal(allResumedText.split(chunk.trimEnd()).length - 1, largeLines)
  assert.ok(!requests[1].includes("<prompt_batch"))
  assert.ok(!requests[1].includes("<conversation_history>"))
})

test("Transcript reads incremental UTF-8 rows, tracks client tool steps, handles rewrites and skips earlier resumed inputs", async t => {
  const brain = await fs.mkdtemp(path.join(os.tmpdir(), "agy-transcript-test-"))
  t.after(() => fs.rm(brain, { recursive: true, force: true }))
  const id = "00000000-0000-0000-0000-000000000001"
  const file = transcriptFile(brain, id)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })
  const thinking = []
  const recorded = []
  const returned = new Map([[1, { isError: false }], [2, { isError: true }]])
  const allowed = new Set([bridgeModelName("echo")])
  const transcript = new Transcript(brain, "Run\ttool", allowed, {
    toolThinking: text => thinking.push(text),
    toolReturned: ordinal => returned.get(ordinal),
    toolRecorded: ordinal => recorded.push(ordinal),
  })
  assert.equal(await transcript.read(), false)

  const opening = [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nRun    tool\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", {
      step_index: 10, source: "MODEL", thinking: "step thinking", input_tokens: 5, output_tokens: 2, cache_read_tokens: 1,
      tool_calls: [{ name: "run_command" }, { name: "mcp_bridge_echo" }, { name: "mcp_bridge_echo" }],
    }),
    row("GENERIC", "ERROR", { step_index: 11, source: "MODEL", error: "tool call denied by pre-tool hook: denied" }),
    row("GENERIC", "DONE", { step_index: 12, source: "MODEL" }),
    row("GENERIC", "ERROR", { step_index: 13, source: "MODEL", error: "client tool failed" }),
  ].join("\n") + "\n"
  const finalRow = Buffer.from(row("PLANNER_RESPONSE", "DONE", {
    source: "MODEL", content: "结果 汉字", thinking: "final thought", input_tokens: 4, output_tokens: 3, cache_read_tokens: 2,
  }) + "\n", "utf8")
  // Split inside the multi-byte UTF-8 sequence of the final row.
  const splitAt = finalRow.indexOf(Buffer.from("汉", "utf8")) + 1
  await fs.writeFile(file, Buffer.concat([Buffer.from(opening, "utf8"), finalRow.subarray(0, splitAt)]))
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.id, id)
  assert.equal(transcript.submitted, true)
  assert.equal(transcript.inputs, 1)
  assert.deepEqual(thinking, ["step thinking"])
  assert.deepEqual(recorded, [1, 2])
  assert.equal(transcript.result(), undefined)

  await fs.appendFile(file, finalRow.subarray(splitAt))
  assert.equal(await transcript.read(), true)
  assert.deepEqual(transcript.result(), {
    text: "结果 汉字", thinking: "final thought", inputTokens: 9, outputTokens: 5, cacheReadTokens: 3,
  })
  assert.equal(transcript.usage.steps, 2)
  assert.equal(transcript.usage.toolCalls, 2)

  // A shorter rewritten file resets the offset and re-reads cleanly from the start.
  const rewritten = [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nRun    tool\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "rewritten", input_tokens: 2, output_tokens: 1, cache_read_tokens: 0 }),
  ].join("\n") + "\n"
  await fs.writeFile(file, rewritten)
  assert.equal(await transcript.read(), true)
  assert.deepEqual(transcript.result(), {
    text: "rewritten", thinking: "", inputTokens: 2, outputTokens: 1, cacheReadTokens: 0,
  })

  // Resumed transcript skips earlier USER_INPUT rows and tolerates dropped non-ASCII characters.
  await fs.appendFile(file, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nnext end\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "resumed reply", input_tokens: 3, output_tokens: 1, cache_read_tokens: 1 }),
  ].join("\n") + "\n")
  const resumed = new Transcript(brain, "next\u200b end", allowed, {}, { id, inputs: 1 })
  assert.equal(await resumed.read(), true)
  assert.equal(resumed.inputs, 2)
  assert.deepEqual(resumed.result(), {
    text: "resumed reply", thinking: "", inputTokens: 3, outputTokens: 1, cacheReadTokens: 1,
  })
})

test("Transcript rejects missing kept files, ambiguous conversations, truncated prompts, unrefused tools and errors", async t => {
  const brain = await fs.mkdtemp(path.join(os.tmpdir(), "agy-transcript-err-"))
  t.after(() => fs.rm(brain, { recursive: true, force: true }))
  const idA = "00000000-0000-0000-0000-000000000001"
  const idB = "00000000-0000-0000-0000-000000000002"
  await assert.rejects(assertTranscriptExists(brain, idA), { statusCode: 502 })

  const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })
  const fileA = transcriptFile(brain, idA)
  await fs.mkdir(path.dirname(fileA), { recursive: true })
  await fs.writeFile(fileA, row("USER_INPUT", "DONE", {
    source: "USER_EXPLICIT", content: "<USER_REQUEST>\nhello\n<truncated 5 bytes>\n</USER_REQUEST>",
  }) + "\n")
  await assertTranscriptExists(brain, idA)
  await assert.rejects(new Transcript(brain, "hello world", new Set()).read(), err => {
    assert.equal(err.statusCode, 502)
    assert.equal(err.transcript.at, 20)
    assert.doesNotMatch(JSON.stringify(err.transcript), /world|truncated/)
    return true
  })

  // Unrefused native tool before next planner fails with 502.
  await fs.writeFile(fileA, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", tool_calls: [{ name: "run_command" }] }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "later" }),
  ].join("\n") + "\n")
  await assert.rejects(new Transcript(brain, "hi", new Set()).read(), { statusCode: 502 })

  // Transcript failure row carries nativeError metadata.
  await fs.writeFile(fileA, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "CANCELED", { source: "MODEL", error: "upstream aborted" }),
  ].join("\n") + "\n")
  await assert.rejects(new Transcript(brain, "hi", new Set()).read(), err => {
    assert.equal(err.statusCode, 502)
    assert.deepEqual(err.nativeError, { source: "transcript", type: "PLANNER_RESPONSE", status: "CANCELED", message: "upstream aborted" })
    return true
  })

  // INVALID unknown tool row for a declared client tool fails as tools_not_loaded;
  // an undeclared tool remains a generic 502 transcript failure.
  await fs.writeFile(fileA, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", step_index: 1, tool_calls: [{ name: "mcp_bridge_echo" }] }),
    row("GENERIC", "INVALID", { source: "MODEL", step_index: 2, error: 'unknown tool: "mcp_bridge_echo"' }),
  ].join("\n") + "\n")
  await assert.rejects(new Transcript(brain, "hi", new Set(["mcp_bridge_echo"])).read(), err => {
    assert.equal(err.statusCode, 502)
    assert.equal(err.code, "tools_not_loaded")
    assert.deepEqual(err.nativeError, { source: "transcript", type: "GENERIC", status: "INVALID", message: 'unknown tool: "mcp_bridge_echo"' })
    return true
  })
  await assert.rejects(new Transcript(brain, "hi", new Set(["mcp_bridge_other"])).read(), err => {
    assert.equal(err.statusCode, 502)
    assert.equal(err.code, undefined)
    return true
  })

  // Multiple conversation UUID directories under brain are rejected.
  await fs.mkdir(path.join(brain, idB), { recursive: true })
  await assert.rejects(new Transcript(brain, "hi", new Set()).read(), { statusCode: 502 })
})

test("PTY error banners and launch commands parse status, Error ID and quoted arguments", () => {
  const screen = [
    "plain output line",
    "\x1b[31m⚠ agent executor error: Error 401 unauthorized\x1b[m",
    "\x1b[31m  wrapped detail line\x1b[m",
    "\x1b[90mError ID: abcd-1234\x1b[m",
    "\x1b[31m⚠ Error: generic failure without code\x1b[m",
    "",
  ].join("\r\n")
  const failures = reportedFailures(screen)
  assert.equal(failures.length, 2)
  assert.equal(failures[0].id, "abcd-1234")
  assert.equal(failures[0].error.statusCode, 401)
  assert.match(failures[0].error.nativeError, /wrapped detail line/)
  assert.match(failures[0].error.nativeError, /Error ID: abcd-1234/)
  assert.equal(failures[1].id, undefined)
  assert.equal(failures[1].error.statusCode, 502)
  assert.equal(stripAnsi("\x1b[90m? for shortcuts\x1b[m"), "? for shortcuts")

  const cmd = launchCommand("/tmp/it's agy", "gemini-3-pro", "high", "/tmp/a'b/pty.pid", "conv-1")
  assert.equal(
    cmd,
    "printf '%s' \"$$\" > '/tmp/a'\\''b/pty.pid' && exec '/tmp/it'\\''s agy' '--model' 'gemini-3-pro' '--log-file' '/dev/null' '--conversation' 'conv-1' '--effort' 'high'",
  )
  const customCmd = launchCommand("/tmp/it's agy", "gemini-3-pro", "high", "/tmp/a'b/pty.pid", "conv-1", "main")
  assert.equal(
    customCmd,
    "printf '%s' \"$$\" > '/tmp/a'\\''b/pty.pid' && exec '/tmp/it'\\''s agy' '--model' 'gemini-3-pro' '--log-file' '/dev/null' '--conversation' 'conv-1' '--agent' 'main' '--effort' 'high'",
  )
  const loggedCmd = launchCommand("/tmp/it's agy", "gemini-3-pro", "high", "/tmp/a'b/pty.pid", "conv-1", "main", "/tmp/a'b/agy.log")
  assert.equal(
    loggedCmd,
    "printf '%s' \"$$\" > '/tmp/a'\\''b/pty.pid' && exec '/tmp/it'\\''s agy' '--model' 'gemini-3-pro' '--log-file' '/tmp/a'\\''b/agy.log' '--conversation' 'conv-1' '--agent' 'main' '--effort' 'high'",
  )
})

test("TuiWorkspace validates MCP tools, isolates credentials and settings, and manages kept cleanup", async t => {
  assert.deepEqual(bridgeToolNames(undefined), [])
  assert.deepEqual(bridgeToolNames({ tools: [{ name: "echo_1" }], port: 1234, token: "tok" }), ["echo_1"])
  assert.throws(() => bridgeToolNames({ tools: [], port: 0, token: "tok" }), { statusCode: 502 })
  assert.throws(() => bridgeToolNames({ tools: [{ name: "bad name" }], port: 1234, token: "tok" }), { statusCode: 400 })

  const selected = await fs.mkdtemp(path.join(os.tmpdir(), "agy-selected-"))
  t.after(() => fs.rm(selected, { recursive: true, force: true }))
  const credFile = tokenFile(selected)
  await fs.mkdir(path.dirname(credFile), { recursive: true })
  await fs.writeFile(credFile, "selected token")

  const workspace = new TuiWorkspace()
  t.after(() => workspace.root && fs.rm(workspace.root, { recursive: true, force: true }))
  const mcp = { tools: [{ name: "echo" }], port: 4567, token: "secret-tok" }
  const local = await workspace.prepare({
    HOME: selected,
    ANTIGRAVITY_GEMINI_DIR: "/override",
    AGY_CLI_INTERACTIVE_HEADLESS: "1",
  }, mcp, ["echo"])
  const { scratch, logFile } = await workspace.prepareLaunch()
  assert.equal(logFile, path.join(scratch, "agy.log"))
  const home = local.env.HOME
  const cli = path.dirname(tokenFile(home))
  assert.notEqual(home, selected)
  assert.equal(await fs.readFile(tokenFile(home), "utf8"), "selected token")
  assert.equal(local.env.ANTIGRAVITY_GEMINI_DIR, undefined)
  assert.equal(local.env.AGY_CLI_INTERACTIVE_HEADLESS, undefined)
  assert.equal(local.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true")
  const settings = JSON.parse(await fs.readFile(path.join(cli, "settings.json"), "utf8"))
  assert.equal(settings.strictMode, true)
  assert.deepEqual(settings.permissions.allow, ["mcp(bridge/echo)"])
  const mcpCfg = JSON.parse(await fs.readFile(path.join(path.dirname(cli), "config", "mcp_config.json"), "utf8"))
  assert.equal(mcpCfg.mcpServers.bridge.env.AGY_BRIDGE_CONTROL_PORT, "4567")
  const agentMd = await fs.readFile(path.join(local.cwd, ".agents", "agents", "main", "agent.md"), "utf8")
  assert.match(agentMd, /^---\nname: main\n[\s\S]*\ntools: \[\]\ninheritMcp: true\ninheritCustomizations: false\nexcludeDefaultComponents: true\n---\nUse only the client MCP tools for tool calls\.[^\n]*\n$/)
  assert.match(agentMd, /mcp_bridge_<name>/)
  assert.match(agentMd, /`list_resources`, `read_resource`, and `manage_task`, is a disabled tool/)
  await assert.rejects(fs.stat(path.join(local.cwd, "AGENTS.md")), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(local.cwd, ".agents", "hooks.json")), { code: "ENOENT" })
  const invalid = new TuiWorkspace()
  await assert.rejects(invalid.prepare({ HOME: selected }, undefined, [], "../escape"), { statusCode: 400 })
  assert.equal(invalid.root, undefined)

  // Keeping a conversation removes only the per-launch scratch dir.
  await workspace.cleanup(true)
  await assert.rejects(fs.stat(scratch), { code: "ENOENT" })
  await fs.stat(workspace.root)

  // Resuming with ADC, no bridge tools, and default-agent fallback removes stale token, mcp_config.json and custom agent files.
  const resumed = new TuiWorkspace({ directory: workspace.root })
  const adcPath = path.join(selected, "adc.json")
  const localAdc = await resumed.prepare({
    HOME: selected,
    AGY_ADC_AUTH: "true",
    GOOGLE_APPLICATION_CREDENTIALS: adcPath,
  }, undefined, [], null)
  assert.equal(localAdc.env.GOOGLE_APPLICATION_CREDENTIALS, path.resolve(adcPath))
  await assert.rejects(fs.stat(tokenFile(localAdc.env.HOME)), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(path.dirname(cli), "config", "mcp_config.json")), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(localAdc.cwd, ".agents", "agents")), { code: "ENOENT" })
  const defaultRules = await fs.readFile(path.join(localAdc.cwd, "AGENTS.md"), "utf8")
  assert.equal(defaultRules, agentMd.split("\n---\n").at(-1))
  await fs.stat(path.join(localAdc.cwd, ".agents", "skills.json"))
  await fs.stat(path.join(localAdc.cwd, ".agents", "hooks.json"))

  // Default-agent staging preserves its PreToolUse gate alongside magpie-input PreInvocation.
  await stageInputSteps(localAdc.cwd, ["step-1\n", "step-2\n"])
  const defaultHooks = JSON.parse(await fs.readFile(path.join(localAdc.cwd, ".agents", "hooks.json"), "utf8"))
  assert.ok(defaultHooks["magpie-tool-gate"]?.PreToolUse)
  assert.ok(defaultHooks["magpie-input"]?.PreInvocation?.[0]?.command)
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(localAdc.cwd, ".agents", "input-steps.json"), "utf8")),
    { injectSteps: [{ userMessage: "step-1\n" }, { userMessage: "step-2\n" }] },
  )

  // Custom-agent multi-step launch enables inheritCustomizations and stages only magpie-input.
  await resumed.prepare({ HOME: selected }, undefined, [], "main", true)
  assert.match(await fs.readFile(path.join(localAdc.cwd, ".agents", "agents", "main", "agent.md"), "utf8"), /inheritCustomizations: true/)
  await stageInputSteps(localAdc.cwd, ["step-a\n"])
  const customHooks = JSON.parse(await fs.readFile(path.join(localAdc.cwd, ".agents", "hooks.json"), "utf8"))
  assert.equal(customHooks["magpie-tool-gate"], undefined)
  assert.ok(customHooks["magpie-input"]?.PreInvocation?.[0]?.command)

  // Switching back to an ordinary custom-agent turn clears default-agent and staged input-step files cleanly.
  await resumed.prepare({ HOME: selected }, undefined, [], "main")
  await assert.rejects(fs.stat(path.join(localAdc.cwd, "AGENTS.md")), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(localAdc.cwd, ".agents", "skills.json")), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(localAdc.cwd, ".agents", "hooks.json")), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(localAdc.cwd, ".agents", "input-steps.json")), { code: "ENOENT" })
  await assert.rejects(fs.stat(path.join(localAdc.cwd, ".agents", "tool-gate.cmd")), { code: "ENOENT" })
  // AGY freezes first-turn instructions: adding or removing tools must not change them.
  assert.equal(await fs.readFile(path.join(localAdc.cwd, ".agents", "agents", "main", "agent.md"), "utf8"), agentMd)
  const noTools = JSON.parse(await fs.readFile(path.join(cli, "settings.json"), "utf8"))
  assert.deepEqual(noTools.permissions.allow, [])
  assert.ok(noTools.permissions.deny.includes("mcp(*)"))

  await resumed.cleanup(false)
  await assert.rejects(fs.stat(workspace.root), { code: "ENOENT" })
})

test("Transcript confirms ordered inputSteps with SYSTEM_SDK source and flags partial submissions", async t => {
  const brain = await fs.mkdtemp(path.join(os.tmpdir(), "agy-transcript-steps-"))
  t.after(() => fs.rm(brain, { recursive: true, force: true }))
  const id = "00000000-0000-0000-0000-000000000001"
  const file = transcriptFile(brain, id)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })
  const allowed = new Set([bridgeModelName("echo")])
  const steps = ["part one\n", "part two\n"]

  await fs.writeFile(file, row("USER_INPUT", "DONE", {
    source: "USER_EXPLICIT", content: "<USER_REQUEST>\ncarrier\n</USER_REQUEST>",
  }) + "\n")
  const transcript = new Transcript(brain, "carrier", allowed, {}, undefined, steps)
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.submitted, false)
  assert.equal(transcript.partialSubmission, true)
  assert.equal(transcript.inputs, 1)

  await fs.appendFile(file, row("USER_INPUT", "DONE", {
    source: "SYSTEM_SDK", content: "<USER_REQUEST>\npart one\n\n</USER_REQUEST>",
  }) + "\n")
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.submitted, false)
  assert.equal(transcript.partialSubmission, true)
  assert.equal(transcript.inputs, 2)

  await fs.appendFile(file, [
    row("USER_INPUT", "DONE", { source: "SYSTEM_SDK", content: "<USER_REQUEST>\npart two\n\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "complete", input_tokens: 8, output_tokens: 3, cache_read_tokens: 1 }),
  ].join("\n") + "\n")
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.submitted, true)
  assert.equal(transcript.partialSubmission, false)
  assert.equal(transcript.inputs, 3)
  assert.equal(transcript.result()?.text, "complete")

  // A planner row before all injected steps arrive fails with partialSubmission set.
  await fs.writeFile(file, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\ncarrier\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", { source: "MODEL", content: "too early" }),
  ].join("\n") + "\n")
  const early = new Transcript(brain, "carrier", allowed, {}, undefined, steps)
  await assert.rejects(early.read(), { statusCode: 502 })
  assert.equal(early.submitted, false)
  assert.equal(early.partialSubmission, true)

  // An injected step recorded with the wrong source is rejected.
  await fs.writeFile(file, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\ncarrier\n</USER_REQUEST>" }),
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\npart one\n\n</USER_REQUEST>" }),
  ].join("\n") + "\n")
  const wrongSource = new Transcript(brain, "carrier", allowed, {}, undefined, steps)
  await assert.rejects(wrongSource.read(), { statusCode: 502 })
  assert.equal(wrongSource.submitted, false)
  assert.equal(wrongSource.partialSubmission, true)
})

test("Transcript serializes concurrent reads and retains fatal errors across callers", async t => {
  const brain = await fs.mkdtemp(path.join(os.tmpdir(), "agy-transcript-sync-"))
  t.after(() => fs.rm(brain, { recursive: true, force: true }))
  const id = "00000000-0000-0000-0000-000000000001"
  const file = transcriptFile(brain, id)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })
  const allowed = new Set([bridgeModelName("echo")])

  await fs.writeFile(file, row("USER_INPUT", "DONE", {
    source: "USER_EXPLICIT", content: "<USER_REQUEST>\nfirst turn\n</USER_REQUEST>",
  }) + "\n")
  const transcript = new Transcript(brain, "second turn", allowed, {}, { id, inputs: 1 })
  assert.equal(await transcript.read(), true)
  assert.equal(transcript.submitted, false)

  await fs.appendFile(file, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nsecond turn\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "DONE", {
      step_index: 2, source: "MODEL", input_tokens: 6, output_tokens: 2, cache_read_tokens: 1,
      tool_calls: [{ name: "mcp_bridge_echo" }],
    }),
  ].join("\n") + "\n")
  const [first, second] = await Promise.all([transcript.read(), transcript.read()])
  assert.equal(first, true)
  assert.equal(second, false)
  assert.equal(transcript.submitted, true)
  assert.equal(transcript.inputs, 2)
  assert.deepEqual(transcript.usage, { inputTokens: 6, outputTokens: 2, cacheReadTokens: 1, steps: 1, toolCalls: 1 })

  // A fatal mismatch read by one caller is preserved for the next caller.
  await fs.writeFile(file, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nfirst turn\n</USER_REQUEST>" }),
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nwrong prompt\n</USER_REQUEST>" }),
  ].join("\n") + "\n")
  const mismatch = new Transcript(brain, "expected prompt", allowed, {}, { id, inputs: 1 })
  await assert.rejects(mismatch.read(), { statusCode: 502 })
  assert.equal(mismatch.submitted, false)
  await assert.rejects(mismatch.read(), { statusCode: 502 })

  // A failure row after a matching USER_INPUT retains submitted=true and re-throws.
  await fs.writeFile(file, [
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nfirst turn\n</USER_REQUEST>" }),
    row("USER_INPUT", "DONE", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\nexpected prompt\n</USER_REQUEST>" }),
    row("PLANNER_RESPONSE", "CANCELED", { source: "MODEL", error: "interrupted after submit" }),
  ].join("\n") + "\n")
  const failed = new Transcript(brain, "expected prompt", allowed, {}, { id, inputs: 1 })
  await assert.rejects(failed.read(), err => {
    assert.equal(err.statusCode, 502)
    assert.equal(err.nativeError.status, "CANCELED")
    return true
  })
  assert.equal(failed.submitted, true)
  await assert.rejects(failed.read(), err => {
    assert.equal(err.statusCode, 502)
    assert.equal(err.nativeError.status, "CANCELED")
    return true
  })
})

test("runTui registers submissionCheck only after paste and confirms USER_INPUT on demand before the poll", linux, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-tui-submit-check-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const selected = path.join(dir, "selected")
  const credential = tokenFile(selected)
  await fs.mkdir(path.dirname(credential), { recursive: true })
  await fs.writeFile(credential, "native token fixture")

  const id = "00000000-0000-0000-0000-000000000001"
  const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  const waitFile = async file => {
    for (let i = 0; i < 400; i++) {
      try { await fs.access(file); return } catch {}
      await delay(10)
    }
    throw new Error(`timed out waiting for ${file}`)
  }

  const fakeAgy = path.join(dir, "fake-agy")
  await fs.writeFile(fakeAgy, [
    "#!/usr/bin/env node",
    "import fs from 'node:fs'",
    "import path from 'node:path'",
    "const { HOME, SIGNAL_DIR, FAIL_AFTER_INPUT } = process.env",
    `const file = path.join(HOME, '.gemini/antigravity-cli/brain/${id}/.system_generated/logs/transcript_full.jsonl')`,
    "const row = (type, status, fields) => JSON.stringify({ type, status, ...fields })",
    "const wait = name => new Promise(resolve => { const p = path.join(SIGNAL_DIR, name); const iv = setInterval(() => { if (fs.existsSync(p)) { clearInterval(iv); resolve() } }, 5) })",
    "process.stdin.setRawMode(true)",
    "let input = ''",
    "let attachHandled = false",
    "let pasteHandled = false",
    "process.stdin.setEncoding('utf8').on('data', async chunk => {",
    "  input += chunk",
    "  if (!attachHandled && input.includes('\\x16')) {",
    "    attachHandled = true",
    "    input = input.replace('\\x16', '')",
    "    fs.writeFileSync(path.join(SIGNAL_DIR, 'attach-seen'), '1')",
    "    await wait('release-attach')",
    "    process.stdout.write('▸ 📎 1 media attached (ctrl+o to expand)\\r\\n')",
    "  }",
    "  if (!pasteHandled && input.endsWith('\\x1b[201~\\r')) {",
    "    pasteHandled = true",
    "    const prompt = input.slice(input.indexOf('\\x1b[200~') + 6, -7)",
    "    fs.writeFileSync(path.join(SIGNAL_DIR, 'paste-seen'), '1')",
    "    await wait('write-input')",
    "    fs.appendFileSync(file, row('USER_INPUT', 'DONE', { source: 'USER_EXPLICIT', content: `<USER_REQUEST>\\n${prompt}\\n</USER_REQUEST>` }) + '\\n')",
    "    if (FAIL_AFTER_INPUT === '1') {",
    "      fs.appendFileSync(file, row('PLANNER_RESPONSE', 'CANCELED', { source: 'MODEL', error: 'on-demand failure' }) + '\\n')",
    "      fs.writeFileSync(path.join(SIGNAL_DIR, 'input-written'), '1')",
    "      return",
    "    }",
    "    fs.writeFileSync(path.join(SIGNAL_DIR, 'input-written'), '1')",
    "    await wait('finish-turn')",
    "    fs.appendFileSync(file, row('PLANNER_RESPONSE', 'DONE', { source: 'MODEL', content: 'confirmed reply', input_tokens: 4, output_tokens: 2, cache_read_tokens: 1 }) + '\\n')",
    "  }",
    "})",
    "setInterval(() => {}, 1000)",
    "process.stdout.write('\\x1b[?2004h\\x1b[90m? for shortcuts\\x1b[m\\r\\n')",
  ].join("\n") + "\n", { mode: 0o700 })

  const seedKept = async name => {
    const convDir = path.join(dir, name)
    const file = transcriptFile(path.join(convDir, "home", ".gemini", "antigravity-cli", "brain"), id)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({
      type: "USER_INPUT", status: "DONE", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nold turn\n</USER_REQUEST>",
    }) + "\n")
    return { directory: convDir, id, inputs: 1 }
  }

  // Case 1: submissionCheck is absent during ready/paste, false after paste before USER_INPUT,
  // and immediately confirms USER_INPUT on demand with a single "submitted" phase.
  const signalsA = path.join(dir, "signals-a")
  await fs.mkdir(signalsA)
  const keptA = await seedKept("kept-a")
  const phasesA = []
  let checkA = null
  const envA = { PATH: process.env.PATH, HOME: selected, SIGNAL_DIR: signalsA }
  const turnA = runTui(fakeAgy, {
    env: envA,
    parts: [{ type: "text", text: "Resumed prompt." }, { type: "image", mimeType: "image/png", data: PNG_1X1 }],
    model: "chosen-model",
    timeoutMs: 5000,
    keep: true,
    resume: keptA,
    observer: {
      phase: name => phasesA.push(name),
      submissionCheck: fn => { checkA = fn },
    },
  })
  await waitFile(path.join(signalsA, "attach-seen"))
  assert.deepEqual(phasesA, ["ready"])
  assert.equal(checkA, null, "submissionCheck must not exist while paste is still in progress")
  await fs.writeFile(path.join(signalsA, "release-attach"), "1")

  await waitFile(path.join(signalsA, "paste-seen"))
  assert.equal(typeof checkA, "function")
  assert.equal(await checkA(), false, "USER_INPUT is not recorded yet after paste")
  assert.deepEqual(phasesA, ["ready"])

  await fs.writeFile(path.join(signalsA, "write-input"), "1")
  await waitFile(path.join(signalsA, "input-written"))
  assert.equal(await checkA(), true, "on-demand check confirms USER_INPUT before the next poll")
  assert.deepEqual(phasesA, ["ready", "submitted"])

  await fs.writeFile(path.join(signalsA, "finish-turn"), "1")
  const replyA = await turnA
  assert.equal(replyA.text, "confirmed reply")
  assert.equal(replyA.conversation.inputs, 2)
  assert.deepEqual(phasesA, ["ready", "submitted"], "submitted phase is emitted once")
  assert.equal(checkA, null, "submissionCheck is cleared on exit")

  // Case 2: if an on-demand check observes a transcript error after USER_INPUT,
  // it returns false and runTui still fails promptly while retaining the recorded turn.
  const signalsB = path.join(dir, "signals-b")
  await fs.mkdir(signalsB)
  const keptB = await seedKept("kept-b")
  const phasesB = []
  let checkB = null
  const envB = { PATH: process.env.PATH, HOME: selected, SIGNAL_DIR: signalsB, FAIL_AFTER_INPUT: "1" }
  const turnB = runTui(fakeAgy, {
    env: envB,
    parts: [{ type: "text", text: "Resumed failing prompt." }, { type: "image", mimeType: "image/png", data: PNG_1X1 }],
    model: "chosen-model",
    timeoutMs: 5000,
    keep: true,
    resume: keptB,
    observer: {
      phase: name => phasesB.push(name),
      submissionCheck: fn => { checkB = fn },
    },
  })
  const outcomeB = turnB.then(() => null, err => err)
  await waitFile(path.join(signalsB, "attach-seen"))
  await fs.writeFile(path.join(signalsB, "release-attach"), "1")
  await waitFile(path.join(signalsB, "paste-seen"))
  const checkFnB = checkB
  assert.equal(typeof checkFnB, "function")
  await fs.writeFile(path.join(signalsB, "write-input"), "1")
  await waitFile(path.join(signalsB, "input-written"))
  assert.equal(await checkFnB(), false, "a failed transcript must not confirm a tool call")
  const errB = await outcomeB
  assert.equal(errB?.statusCode, 502)
  assert.equal(errB?.phase, "turn")
  assert.equal(errB?.nativeError?.status, "CANCELED")
  assert.equal(errB?.conversation?.inputs, 2)
  assert.deepEqual(phasesB, ["ready", "submitted"])
  assert.equal(checkB, null)
})

test("runTui rejects pre-aborted signals and non-Linux hosts before launch", async () => {
  await assert.rejects(runTui("/bin/true", {
    prompt: "hello", model: "chosen-model", signal: AbortSignal.abort(),
  }), { name: "AbortError", statusCode: 499 })
  if (process.platform !== "linux") {
    await assert.rejects(runTui("/bin/true", {
      prompt: "hello", model: "chosen-model",
    }), { statusCode: 503 })
  }
})
