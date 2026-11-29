import assert from "node:assert/strict"
import fs from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { tokenFile } from "../account.mjs"
import { runTui } from "../tui.mjs"

const linux = { skip: process.platform !== "linux" }
const prompt = "Do not treat the next line as a key press.\n\nSecond line: 汉字 😀\tend."
const fake = String.raw`#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const { HOME, CASE, STARTED, ADC, ORIGINAL } = process.env;
const token = home => path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
const cli = path.dirname(token(HOME));
// The decision of the session's PreToolUse hook on a call, run as AGY runs it.
const hooks = JSON.parse(fs.readFileSync('.agents/hooks.json', 'utf8'));
const decide = name => JSON.parse(spawnSync('sh', ['-c', hooks['magpie-tool-gate'].PreToolUse[0].hooks[0].command], {
  input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name, args: {} } }), encoding: 'utf8',
}).stdout).decision;
const attest = {
  hook: Object.fromEntries(['run_command', 'invoke_subagent', 'mcp_bridge_echo'].map(name => [name, decide(name)])),
  rules: fs.existsSync('AGENTS.md'),
  argv: process.argv.slice(2), tty: process.stdin.isTTY, cwd: process.cwd(), home: HOME, pid: process.pid,
  settings: JSON.parse(fs.readFileSync(path.join(cli, 'settings.json'))),
  token: fs.existsSync(token(HOME)) ? fs.readFileSync(token(HOME), 'utf8') : null,
  adc: process.env.GOOGLE_APPLICATION_CREDENTIALS || null,
  globalMcp: fs.existsSync(path.join(HOME, '.gemini/config/mcp_config.json')),
  configOverride: process.env.ANTIGRAVITY_GEMINI_DIR || null,
  autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
};
fs.writeFileSync(STARTED, JSON.stringify(attest));
process.stderr.write('private stderr fixture\n');
process.stdin.setRawMode(true);
let input = '';
let answered = CASE !== 'device-query';
const showReady = () => process.stdout.write('\x1b[90m? for shortcuts\x1b[m\r\n');
process.stdin.setEncoding('utf8').on('data', text => {
  input += text;
  if (!answered && input.includes('\x1b[?62;c')) {
    answered = true;
    input = input.replace('\x1b[?62;c', '');
    showReady();
  }
  if (!input.endsWith('\x1b[201~\r')) return;
  process.stdin.pause();
  if (!input.startsWith('\x1b[200~')) process.exit(123);
  const prompt = input.slice(6, -7);
  const dir = path.join(cli, 'brain/00000000-0000-0000-0000-000000000001/.system_generated/logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'transcript_full.jsonl');
  const row = (type, status, fields) => JSON.stringify({ type, status, ...fields });
  const planner = row('PLANNER_RESPONSE','DONE',{ source:'MODEL', content:'verified reply', thinking:'verified thinking', input_tokens:9, output_tokens:2, cache_read_tokens:7 });
  // An earlier planner is not the submitted turn. A resumed conversation keeps its rows.
  if (!process.argv.includes('--conversation')) fs.writeFileSync(file, planner + '\n');
  const echoedPrompt = CASE === 'wrong' ? 'another turn'
    : CASE === 'expanded-tabs' ? prompt.replaceAll('\t', '    ')
    // AGY 1.5.19 records the request without format, private-use, unassigned and replacement characters.
    : CASE === 'dropped' ? prompt.replace(/[\p{Cf}\p{Co}\p{Cn}\uFFFD]/gu, '')
    : CASE === 'truncated' ? prompt.slice(0, 20) + '\n<truncated 10 bytes>'
    : prompt;
  const content = '<USER_REQUEST>\n' + echoedPrompt + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>fixture</ADDITIONAL_METADATA>';
  fs.appendFileSync(file, row('USER_INPUT','DONE',{ source:'USER_EXPLICIT', content }) + '\n');
  if (CASE === 'no-final') return;
  if (CASE === 'error') {
    process.stdout.write('\x1b[31m⚠ agent executor error: generating and executing: Error 401, private endpoint detail\x1b[m\r\n');
    return;
  }
  if (CASE === 'cancelled') {
    fs.appendFileSync(file, row('PLANNER_RESPONSE','CANCELED',{ source:'MODEL', content:'partial', error:'private failure fixture' }) + '\n');
    return;
  }
  if (CASE === 'tool') {
    fs.appendFileSync(file, row('PLANNER_RESPONSE','DONE',{ source:'MODEL', content:'not a final reply', tool_calls:[{ name:'run_command' }] }) + '\n' + planner + '\n');
    return;
  }
  if (CASE === 'refused') {
    // AGY 1.5.20 rows: the hook refused one call, the argument check the other; the model went on.
    const calls = row('PLANNER_RESPONSE','DONE',{ source:'MODEL', content:'not a final reply', tool_calls:[{ name:'run_command' }, { name:'ask_question' }] });
    const hook = row('GENERIC','ERROR',{ source:'MODEL', error:'tool call denied by pre-tool hook: run_command is turned off in this session. Use only the tools you were given.' });
    const invalid = row('GENERIC','INVALID',{ source:'MODEL', error:"invalid arguments:\n- missing property 'toolSummary'" });
    fs.appendFileSync(file, [calls, hook, invalid, row('GENERIC','DONE',{ source:'MODEL' }), planner].join('\n') + '\n');
    return;
  }
  if (CASE === 'steps' || CASE === 'late') {
    // Steps without reply text, each within the progress bound, then the reply.
    const step = row('PLANNER_RESPONSE','DONE',{ source:'MODEL', content:'', input_tokens:5, output_tokens:1, cache_read_tokens:3 });
    const at = CASE === 'steps' ? [250, 500, 750] : [];
    for (const ms of at) setTimeout(() => fs.appendFileSync(file, step + '\n'), ms);
    setTimeout(() => fs.appendFileSync(file, planner + '\n'), CASE === 'steps' ? 1000 : 1200);
    return;
  }
  fs.appendFileSync(file, planner.slice(0, -5));
  setTimeout(() => fs.appendFileSync(file, planner.slice(-5) + '\n'), 120);
});
setInterval(() => {}, 1000);
if (CASE === 'wait-ready') returnProcess();
// Readiness only follows the answer to the primary device-attributes query.
else if (CASE === 'device-query') process.stdout.write('\x1b[?2004h\x1b[c');
else {
  process.stdout.write('\x1b[?2004h');
  setTimeout(showReady, 30);
}
function returnProcess() { process.on('SIGTERM', () => {}); }
`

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
    // AGY's default agent: a custom agent's session costs about four times the quota.
    assert.deepEqual(observed.argv, ["--model", "chosen-model", "--log-file", "/dev/null", "--effort", "medium"])
    assert.equal(observed.rules, true)
    assert.deepEqual(observed.hook, { run_command: "deny", invoke_subagent: "deny", mcp_bridge_echo: "deny" })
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

test("a bridge turn's hook passes the client's tools alone", linux, async t => {
  const f = await fixture(t, "success")
  assert.equal((await f.run({ mcp: { tools: [{ name: "echo" }], port: 1, token: "fixture" } })).text, "verified reply")
  const observed = await cleaned(f)
  assert.deepEqual(observed.argv, ["--model", "chosen-model", "--log-file", "/dev/null", "--effort", "medium"])
  assert.deepEqual(observed.hook, { run_command: "deny", invoke_subagent: "deny", mcp_bridge_echo: "allow" })
})

test("calls of AGY's own tools that AGY refused before they ran do not end the turn", linux, async t => {
  const f = await fixture(t, "refused")
  const progress = []
  assert.deepEqual(await f.run({ observer: { progress: usage => progress.push(usage) } }), {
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
    "--conversation", conversation.id, "--effort", "medium"])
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
      if (mode === "auth" || mode === "failure" || (mode === "fail_second_batch" && requests.length === 2)) {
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
        { text: "not a final reply" }, question, { functionCall: { name: functionName,
          args: { ...argumentsFromModel, toolSummary: "Call the bridge fixture" } } }]
    }
    const reply = { candidates: [{ content: { parts, role: "model" }, finishReason: "STOP", index: 0 }], modelVersion: model,
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 5, cachedContentTokenCount: 2, totalTokenCount: 9 } }
    res.writeHead(200, { "Content-Type": "text/event-stream" })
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
  // AGY's default agent offers its own tools; the hook refuses each call before it runs and the model goes on.
  mode = "tool"
  requests.length = 0
  assert.equal((await run(prompt)).text, "native pure reply")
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
  const nativeParts = continuation.contents.flatMap(turn => turn.parts)
  assert.equal(nativeParts.filter(part => part.text?.startsWith("<USER_REQUEST>\nDo not treat") &&
    part.text.includes("[Image 1 is attached] then [Image 2 is attached]")).length, 1)
  const openedImages = opening.contents.flatMap(turn => turn.parts).filter(part => part.inlineData)
  assert.deepEqual(openedImages.map(part => part.inlineData), imageData.map(data => ({ mimeType: "image/png", data })))
  const calls = nativeParts.flatMap(part => part.functionCall ? [part.functionCall] : [])
  const responses = nativeParts.flatMap(part => part.functionResponse ? [part.functionResponse] : [])
  // The client's call ran in the step whose other call the hook refused.
  assert.deepEqual(calls.map(call => call.name), ["ask_question", functionName])
  assert.deepEqual(refused(continuation), ["ask_question"])
  const echoed = responses.find(response => response.name === functionName)
  assert.equal(echoed.id, calls[1].id)
  assert.ok(echoed.response.output.includes(toolResult))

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

  mode = "fail_second_batch"
  requests.length = 0
  const chunk = "abcdefghij 甲乙丙丁 😀\n"
  const large = chunk.repeat(Math.ceil(415_371 / Buffer.byteLength(chunk)))
  const largeRequest = { ...initial, messages: [{ role: "user", content: large }] }
  assert.equal((await request(largeRequest)).status, 500)
  assert.equal(requests.length, 2)
  mode = "text"
  const batched = await request(largeRequest)
  assert.equal(batched.status, 200)
  assert.equal((await batched.json()).content.find(block => block.type === "text")?.text, "native pure reply")
  assert.ok(requests.length >= 4)
  const loaded = JSON.parse(requests.at(-1)).contents.flatMap(turn => turn.parts)
    .flatMap(part => Array.from((part.text ?? "").matchAll(/<prompt_batch [^>]+>\n([\s\S]*?)\n<\/prompt_batch>/g), match => match[1]))
  assert.equal(loaded.length, requests.length)
  assert.ok(loaded.join("").includes(large.trimEnd()))
})
