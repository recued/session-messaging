import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';

const [cli, brokerSocket] = process.argv.slice(2);
assert.ok(cli && brokerSocket, 'Run the native smoke test through npm run test:package -- --native');
const run = promisify(execFile);
const temp = await mkdtemp('/tmp/sm-native-');
const appSocket = join(temp, 'codex.sock');
const codeHome = join(temp, 'codex');
const claudeConfig = join(temp, 'claude');
const baseEnv = { PATH: process.env.PATH, TERM: 'dumb', NO_COLOR: '1' };
const workspace = 'native-package-check';
const query = 'Check the two native inboxes in this package test';
const answer = 'The native Claude Bash tool replied';
const messageId = Promise.withResolvers();
const processes = [];
const logs = [];
const pending = new Map();
let ws;
let sequence = 0;
let codexJoinIssued = false;
let claudeJoinIssued = false;
let replyIssued = false;
let codexReceivedReply = false;

function shell(...args) {
  return [cli, ...args, '--socket', brokerSocket].map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
}

function event(response, type, data) {
  response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

function codexResponse(res, call) {
  const n = ++sequence;
  const response = { id: `resp_${n}`, object: 'response', created_at: 1, model: 'gpt-5-mini', status: 'in_progress', output: [] };
  const item = call
    ? { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: call.name, arguments: JSON.stringify(call.args), status: 'completed' }
    : { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Fixture turn complete.', annotations: [] }] };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  event(res, 'response.created', { response });
  event(res, 'response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress' } });
  if (!call) event(res, 'response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'Fixture turn complete.' });
  event(res, 'response.output_item.done', { output_index: 0, item });
  event(res, 'response.completed', {
    response: { ...response, output: [item], status: 'completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
  });
  res.end();
}

function claudeResponse(res, command) {
  const n = ++sequence;
  const usage = { input_tokens: 10, output_tokens: 5 };
  const block = command ? { type: 'tool_use', id: `toolu_${n}`, name: 'Bash', input: {} } : { type: 'text', text: '' };
  const delta = command
    ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'Run the isolated package check' }) }
    : { type: 'text_delta', text: 'Fixture turn complete.' };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'local-package-test' });
  event(res, 'message_start', {
    message: { id: `msg_${n}`, type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-5-20250929', stop_reason: null, stop_sequence: null, usage },
  });
  event(res, 'content_block_start', { index: 0, content_block: block });
  event(res, 'content_block_delta', { index: 0, delta });
  event(res, 'content_block_stop', { index: 0 });
  event(res, 'message_delta', { delta: { stop_reason: command ? 'tool_use' : 'end_turn', stop_sequence: null }, usage });
  event(res, 'message_stop', {});
  res.end();
}

async function modelRequest(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  const content = JSON.stringify(body.input ?? body.messages ?? []);
  if (req.url.startsWith('/v1/responses')) {
    let call;
    if (!codexJoinIssued && content.includes('JOIN_CODEX_FIXTURE')) {
      const command = shell('join', '--workspace', workspace, '--codex-socket', appSocket);
      const names = body.tools.map(tool => tool.name);
      call = names.includes('exec_command')
        ? { name: 'exec_command', args: { cmd: command, workdir: temp } }
        : { name: 'shell_command', args: { command, workdir: temp } };
      codexJoinIssued = true;
    }
    if (content.includes(answer)) codexReceivedReply = true;
    codexResponse(res, call);
  } else if (req.url.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
    let command;
    if (!claudeJoinIssued && content.includes('JOIN_CLAUDE_FIXTURE')) {
      command = shell('join', '--workspace', workspace);
      claudeJoinIssued = true;
    } else if (!replyIssued && content.includes(query)) {
      const id = await messageId.promise;
      assert.ok(content.includes(id), 'Claude received the exact message ID');
      command = shell('reply', id, answer);
      replyIssued = true;
    }
    claudeResponse(res, command);
  } else {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url.includes('count_tokens') ? '{"input_tokens":10}' : '{}');
  }
}

const backend = createServer((req, res) => {
  modelRequest(req, res).catch(error => {
    logs.push(error.message);
    res.destroy();
  });
});

function start(binary, args, env) {
  const child = spawn(binary, args, { cwd: temp, env: { ...baseEnv, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  processes.push(child);
  child.on('error', error => logs.push(error.message));
  child.stderr.on('data', chunk => logs.push(chunk.toString()));
  child.stdout.on('data', chunk => logs.push(chunk.toString()));
  return child;
}

async function waitFor(probe, description) {
  const until = Date.now() + 18_000;
  while (Date.now() < until) {
    const value = await probe();
    if (value) return value;
    await delay(120);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

function appRequest(method, params) {
  const id = `rpc-${++sequence}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`App Server did not respond to ${method}`));
    }, 5_000);
    pending.set(id, (frame) => {
      clearTimeout(timer);
      if (frame.error) reject(new Error(frame.error.message));
      else resolve(frame.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function command(args, env) {
  const { stdout } = await run(cli, [...args, '--socket', brokerSocket], { cwd: temp, env: { ...baseEnv, ...env }, timeout: 8_000 });
  return JSON.parse(stdout);
}

try {
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const base = `http://127.0.0.1:${backend.address().port}`;
  await mkdir(codeHome);
  await mkdir(claudeConfig);
  await writeFile(join(codeHome, 'config.toml'), [
    'model = "gpt-5-mini"', 'model_provider = "fixture"', 'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"', 'check_for_update_on_startup = false',
    '[model_providers.fixture]', 'name = "Fixture"', `base_url = "${base}/v1"`, 'wire_api = "responses"', '',
  ].join('\n'));
  await writeFile(join(claudeConfig, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));

  start('codex', ['app-server', '--listen', `unix://${appSocket}`], { CODEX_HOME: codeHome });
  await waitFor(() => access(appSocket).then(() => true, () => false), 'the Codex App Server socket');
  ws = new WebSocket(`ws+unix://${appSocket}:/`, { handshakeTimeout: 5_000 });
  await once(ws, 'open');
  ws.on('error', error => logs.push(error.message));
  ws.on('message', data => {
    const frame = JSON.parse(data);
    const respond = pending.get(frame.id);
    if (!frame.method && respond) {
      pending.delete(frame.id);
      respond(frame);
    }
    if (frame.params?.item?.type === 'commandExecution' && frame.method === 'item/completed') {
      logs.push(frame.params.item.aggregatedOutput ?? frame.params.item.status);
    }
  });
  await appRequest('initialize', { clientInfo: { name: 'session_messaging_package_test', version: '1.0.0' }, capabilities: { experimentalApi: true } });
  ws.send(JSON.stringify({ method: 'initialized' }));
  const { thread } = await appRequest('thread/start', { cwd: temp });
  await appRequest('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'JOIN_CODEX_FIXTURE', text_elements: [] }] });

  const roster = () => command(['sessions', '--workspace', workspace]);
  const codex = await waitFor(async () => (await roster()).find(({ id }) => id === `codex:${thread.id}`), 'Codex shell registration');
  const claudeId = randomUUID();
  const claude = start('claude', [
    '-p', '--session-id', claudeId, '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--setting-sources', 'user', '--permission-mode', 'dontAsk', '--allowedTools', 'Bash', '--tools', 'Bash',
    '--model', 'claude-sonnet-4-5-20250929', '--settings', '{"crossSessionInbound":"accept","permissions":{"allow":["Bash"]}}',
  ], {
    CLAUDE_CONFIG_DIR: claudeConfig, ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: 'fixture-only',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
  });
  claude.stdin.write(JSON.stringify({
    type: 'user', message: { role: 'user', content: 'JOIN_CLAUDE_FIXTURE' }, session_id: claudeId, parent_tool_use_id: null,
  }) + '\n');
  const recipient = await waitFor(async () => (await roster()).find(({ id }) => id === `claude:${claudeId}`), 'Claude shell registration');
  const codexEnv = { CODEX_THREAD_ID: thread.id };
  const sent = await command(['send', recipient.id, query], codexEnv);
  messageId.resolve(sent.messageId);
  await waitFor(() => codexReceivedReply, 'Codex reading the Claude reply in its original conversation');
  const record = await command(['status', sent.messageId], codexEnv);
  assert.equal(record.replies[0].from, recipient.id);
  assert.equal(record.replies[0].text, answer);
  assert.equal((await command(['status', record.replies[0].id], codexEnv)).deliveries[codex.id].state, 'accepted');
  claude.stdin.end();
  await waitFor(async () => (await roster()).every(({ id }) => id !== recipient.id), 'Claude leaving the roster after its conversation exits');
  await command(['leave'], codexEnv);
  console.log(`Installed CLI round trip passed on ${process.platform}/${process.arch} with real Codex and Claude Code binaries and local model fixtures`);
} catch (error) {
  process.stderr.write(logs.join('').slice(-6_000));
  throw error;
} finally {
  ws?.terminate();
  const exits = processes.filter(p => p.pid && p.exitCode === null && p.signalCode === null).map(async (child) => {
    const finished = once(child, 'close');
    child.kill('SIGTERM');
    await Promise.race([finished, delay(2_000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  backend.close();
  backend.closeAllConnections();
  await Promise.all(exits);
  await rm(temp, { recursive: true, force: true });
}
