// Runs the installed CLI inside real Codex and Claude Code sessions. Local fixtures replace the
// models, so each step is a shell command or another tool call that the client itself executes.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const [cli] = process.argv.slice(2);
assert.ok(cli, 'Run the native smoke test through npm run test:package -- --native');
const run = promisify(execFile);
const temp = await realpath(await mkdtemp('/tmp/sm-native-'));
let appSocket = join(temp, 'codex.sock');
const codexHome = join(temp, 'codex');
const claudeConfig = join(temp, 'claude');
const baseEnv = {
  // The command is on the PATH after a global install, so messages name it without its folder.
  PATH: `${dirname(cli)}${delimiter}${process.env.PATH}`, HOME: temp, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeConfig, TERM: 'dumb', NO_COLOR: '1',
};
const question = 'Which session owns the router fixture?';
const answer = 'This Claude Code session owns it.';
const claudeId = randomUUID();
const processes = [];
const logs = [];
const requests = { codex: [], claude: [] };
// Each step waits for a text in the conversation and then has the client run one command or tool.
const steps = { codex: [], claude: [] };

function event(response, type, data) {
  response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

function codexResponse(res, body, command) {
  const n = requests.codex.length;
  const response = { id: `resp_${n}`, object: 'response', created_at: 1, model: 'gpt-5-mini', status: 'in_progress', output: [] };
  const tool = body.tools?.some(({ name }) => name === 'exec_command')
    ? { name: 'exec_command', args: { cmd: command, workdir: temp } } : { name: 'shell_command', args: { command, workdir: temp } };
  const item = command
    ? { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: tool.name, arguments: JSON.stringify(tool.args), status: 'completed' }
    : { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Fixture turn complete.', annotations: [] }] };
  event(res, 'response.created', { response });
  event(res, 'response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
  event(res, 'response.output_item.done', { output_index: 0, item });
  event(res, 'response.completed', {
    response: { ...response, output: [item], status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
  });
}

function claudeResponse(res, command) {
  const call = typeof command === 'string' ? { name: 'Bash', input: { command, description: 'Run the isolated package check' } } : command;
  const usage = { input_tokens: 10, output_tokens: 5 };
  const n = requests.claude.length;
  event(res, 'message_start', {
    message: { id: `msg_${n}`, type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-5-20250929', stop_reason: null, stop_sequence: null, usage },
  });
  event(res, 'content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: `toolu_${n}`, name: call.name, input: {} } : { type: 'text', text: '' } });
  event(res, 'content_block_delta', {
    index: 0, delta: call ? { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } : { type: 'text_delta', text: 'Fixture turn complete.' },
  });
  event(res, 'content_block_stop', { index: 0 });
  event(res, 'message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage });
  event(res, 'message_stop', {});
}

const backend = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const client = req.url.startsWith('/v1/responses') ? 'codex' : req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens') ? 'claude' : undefined;
  if (!client) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.includes('count_tokens') ? '{"input_tokens":10}' : '{}');
    return;
  }
  const body = JSON.parse(Buffer.concat(chunks));
  const texts = [];
  JSON.stringify(body.input ?? body.messages, (key, value) => { if (typeof value === 'string') texts.push(value); return value; });
  const content = texts.join('\n');
  requests[client].push(content);
  const step = steps[client][0];
  const command = step && content.includes(step.when) ? steps[client].shift().run(content) : undefined;
  // A real model takes longer to answer than the client needs to write its log.
  if (command) await delay(500);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'local-package-test' });
  if (client === 'codex') codexResponse(res, body, command);
  else claudeResponse(res, command);
  res.end();
});

function start(binary, args, env) {
  const child = spawn(binary, args, { cwd: temp, env: { ...baseEnv, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  processes.push(child);
  for (const source of [child.stdout, child.stderr]) source.on('data', (chunk) => logs.push(chunk.toString()));
  child.on('error', (error) => logs.push(error.message));
  return child;
}

async function waitFor(probe, description) {
  for (const until = Date.now() + 18_000; Date.now() < until;) {
    const value = await probe();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

const saw = (client, text) => waitFor(() => requests[client].at(-1)?.includes(text), `${client} to read "${text}"`);

async function connectCodex() {
  await waitFor(() => existsSync(appSocket), 'the Codex App Server socket');
  const ws = new WebSocket(`ws+unix://${appSocket}:/`, { handshakeTimeout: 5_000 });
  await once(ws, 'open');
  let sequence = 0;
  const pending = new Map();
  ws.on('message', (data) => {
    const frame = JSON.parse(data);
    if (!frame.method) pending.get(frame.id)?.(frame);
    if (frame.params?.item?.type === 'commandExecution' && frame.method === 'item/completed') logs.push(frame.params.item.aggregatedOutput ?? '');
  });
  const request = async (method, params) => {
    const id = `rpc-${++sequence}`;
    const answered = new Promise((resolve) => { pending.set(id, resolve); });
    ws.send(JSON.stringify({ id, method, params }));
    const { result, error } = await Promise.race([answered, delay(5_000, { error: { message: `no answer to ${method}` } }, { ref: false })]);
    if (error) throw new Error(error.message);
    return result;
  };
  await request('initialize', { clientInfo: { name: 'session_messaging_package_test', version: '1.0.0' }, capabilities: { experimentalApi: true } });
  ws.send(JSON.stringify({ method: 'initialized' }));
  return { request, close: () => ws.terminate() };
}

async function command(env, ...args) {
  const { stdout } = await run(cli, [...args, '--codex-socket', appSocket], { cwd: temp, env: { ...baseEnv, ...env }, timeout: 15_000 });
  return stdout;
}

let codex;
try {
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const base = `http://127.0.0.1:${backend.address().port}`;
  await mkdir(codexHome);
  await mkdir(claudeConfig);
  await writeFile(join(codexHome, 'config.toml'), [
    'model = "gpt-5-mini"', 'model_provider = "fixture"', 'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"', 'check_for_update_on_startup = false',
    '[model_providers.fixture]', 'name = "Fixture"', `base_url = "${base}/v1"`, 'wire_api = "responses"',
    // Codex would download its plugin catalog in the background, and that can outlive this test.
    '[features]', 'plugins = false', '',
  ].join('\n'));
  await writeFile(join(claudeConfig, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));

  let server = start('codex', ['app-server', '--listen', `unix://${appSocket}`]);
  codex = await connectCodex();
  const { thread } = await codex.request('thread/start', { cwd: temp });
  const codexEnv = { CODEX_THREAD_ID: thread.id };
  const prompt = (text) => codex.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text, text_elements: [] }] });
  const claude = start('claude', [
    '-p', '--session-id', claudeId, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--setting-sources', 'user', '--permission-mode', 'dontAsk', '--tools', 'Bash,Write,ListAgents',
    '--model', 'claude-sonnet-4-5-20250929', '--settings', '{"crossSessionInbound":"accept","permissions":{"allow":["Bash","Write","ListAgents"]}}',
  ], {
    ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'fixture-only', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  });
  const tell = (content) => claude.stdin.write(`${JSON.stringify({
    type: 'user', message: { role: 'user', content }, session_id: claudeId, parent_tool_use_id: null,
  })}\n`);

  // Neither session registers anywhere. Codex asks, and Claude Code runs the command in the message.
  tell('Start the Claude Code fixture');
  await saw('claude', 'Start the Claude Code fixture');
  const listed = JSON.parse(await waitFor(() => command({ CLAUDE_CODE_SESSION_ID: claudeId }, 'sessions', '--json').then((text) => text.includes(claudeId) && text), 'both sessions in the roster'));
  assert.deepEqual(new Set(listed.map(({ id }) => id)), new Set([thread.id, claudeId]));
  steps.codex.push({ when: 'Ask who owns the fixture', run: () => `'${cli}' send ${claudeId} '${question}' --codex-socket '${appSocket}'` });
  steps.claude.push({ when: question, run: (content) => /needs: ([^\]]+)\]/.exec(content)[1].replace('TEXT', answer) });
  await prompt('Ask who owns the fixture');
  await saw('codex', answer);
  const received = requests.codex.at(-1).slice(requests.codex.at(-1).lastIndexOf('Reply '));
  assert.match(received, /^Reply \S+ to \S+ from Claude Code/);
  assert.ok(received.includes(`:\n> ${question}\n${answer}\n`), received);

  const [id] = /[0-9a-f]{8}-0[0-9a-z]{5}/.exec(requests.codex.at(-1));
  const report = await command(codexEnv, 'status', id);
  assert.match(report, /^  delivered +Claude Code/);
  assert.ok(report.includes(answer));

  // The logs of both clients show which session worked on a file.
  const patch = "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: src/router.ts\n+export {};\n*** End Patch\nEOF";
  steps.codex.push({ when: 'Add the router', run: () => patch });
  await prompt('Add the router');
  await waitFor(() => existsSync(join(temp, 'src/router.ts')), 'Codex to add the router');
  steps.claude.push({ when: 'Add the router test', run: () => ({ name: 'Write', input: { file_path: join(temp, 'src/router.test.ts'), content: 'export {};' } }) });
  tell('Add the router test');
  await waitFor(() => existsSync(join(temp, 'src/router.test.ts')), 'Claude Code to add the router test');
  const claudeEnv = { CLAUDE_CODE_SESSION_ID: claudeId };
  assert.match(await command(claudeEnv, 'who', 'src/router.ts'), /^\S+  Codex  .+  edited it 1 minute ago\nAsk with: session-messaging send \S+ 'TEXT' /);
  assert.match(await command(claudeEnv, 'who', 'src/router.test.ts'), /^\S+  Claude Code  .+ \(this session\)  edited it 1 minute ago\n/);

  await command({}, 'hooks', 'install');
  // The open Claude Code session watches its settings file and needs a moment to notice.
  await delay(3_000);
  steps.claude.push({ when: 'Whom can you ask?', run: () => ({ name: 'ListAgents', input: {} }) });
  tell('Whom can you ask?');
  await saw('claude', `run: session-messaging who PATH`);

  // A question comes back after either client compacts the conversation, until it is answered.
  const heading = 'Questions from other sessions that this session has not answered:';
  await command(codexEnv, 'send', claudeId, 'Can the fixture be renamed?', '--ask');
  await saw('claude', 'Can the fixture be renamed?');
  tell('/compact');
  tell('Continue after the compaction');
  await saw('claude', 'Continue after the compaction');
  const reminder = requests.claude.at(-1).split(heading)[1];
  assert.match(reminder ?? 'Claude Code did not show the question again', /^\n\nQuestion .+ ago:\nCan the fixture be renamed\?\n/);
  const [, open] = /reply (\S+)/.exec(reminder);
  await command(claudeEnv, 'reply', open, 'Yes, rename it.');
  await saw('codex', 'Yes, rename it.');

  await command(claudeEnv, 'send', thread.id, 'Can the fixture move?', '--ask');
  await saw('codex', 'Can the fixture move?');
  const [hook] = (await codex.request('hooks/list', { cwds: [temp] })).data[0].hooks;
  // A user does this in the review that Codex shows for a new hook.
  await appendFile(join(codexHome, 'config.toml'), `[hooks.state.${JSON.stringify(hook.key)}]\ntrusted_hash = ${JSON.stringify(hook.currentHash)}\n`);
  codex.close();
  // The npm package can run Codex behind a wrapper, which passes this signal on.
  server.kill('SIGTERM');
  await once(server, 'exit');
  appSocket = join(temp, 'codex-restarted.sock');
  server = start('codex', ['app-server', '--listen', `unix://${appSocket}`]);
  codex = await connectCodex();
  await codex.request('thread/resume', { threadId: thread.id });
  for (const [moment, before] of [['restart', () => {}], ['compaction', () => codex.request('thread/compact/start', { threadId: thread.id })]]) {
    const { length } = requests.codex;
    await before();
    if (moment === 'compaction') await waitFor(() => requests.codex.length > length, 'Codex to compact the conversation').then(() => delay(500));
    await prompt(`Continue after the ${moment}`);
    await saw('codex', `Continue after the ${moment}`);
    assert.match(requests.codex.at(-1).split(heading).at(-1).slice(0, 200), /^\n\nQuestion .+ ago:\nCan the fixture move\?\n/, `Codex did not show the question again after the ${moment}`);
  }

  console.log(`Real Codex and Claude Code sessions exchanged messages, replies, and open questions on ${process.platform}/${process.arch}`);
} catch (error) {
  process.stderr.write(logs.join('').slice(-6_000));
  throw error;
} finally {
  codex?.close();
  await Promise.all(processes.filter((child) => child.pid && child.exitCode === null && child.signalCode === null).map(async (child) => {
    const finished = once(child, 'close');
    child.kill('SIGTERM');
    await Promise.race([finished, delay(2_000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }));
  backend.close();
  backend.closeAllConnections();
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
}
