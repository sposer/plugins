#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const { HOME, CASE, STARTED, ADC, ORIGINAL } = process.env;
const token = home => path.join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
const cli = path.dirname(token(HOME));
// The decision of the session's PreToolUse hook on a call, when running on the default agent.
const hook = fs.existsSync('.agents/hooks.json') ? (() => {
  const hooks = JSON.parse(fs.readFileSync('.agents/hooks.json', 'utf8'));
  const decide = name => JSON.parse(spawnSync('sh', ['-c', hooks['magpie-tool-gate'].PreToolUse[0].hooks[0].command], {
    input: JSON.stringify({ hookEventName: 'PreToolUse', toolCall: { name, args: {} } }), encoding: 'utf8',
  }).stdout).decision;
  return Object.fromEntries(['run_command', 'invoke_subagent', 'mcp_bridge_echo'].map(name => [name, decide(name)]));
})() : null;
const agentFlag = process.argv.indexOf('--agent');
const agentName = agentFlag >= 0 ? process.argv[agentFlag + 1] : null;
const agentFile = agentName ? path.join('.agents', 'agents', agentName, 'agent.md') : null;
const attest = {
  hook,
  agent: agentFile && fs.existsSync(agentFile) ? fs.readFileSync(agentFile, 'utf8') : null,
  rules: fs.existsSync('AGENTS.md'),
  skills: fs.existsSync('.agents/skills.json'),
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
