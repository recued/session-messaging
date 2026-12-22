import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { once } from 'node:events';
import { createConnection, createServer as createSocketServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as nextLoop, setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { WebSocketServer } from 'ws';
import { startBroker } from '../src/broker.mjs';
import { connectPeer, MAX_FRAME_BYTES } from '../src/ipc.mjs';

const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const exec = promisify(execFile);

async function socketDirectory(t) {
  const dir = await mkdtemp('/tmp/session-messaging-test-');
  t.after(() => rm(dir, { force: true, recursive: true }));
  return { dir, socket: join(dir, 'bridge.sock') };
}

async function setup(t, options) {
  const { dir, socket } = await socketDirectory(t);
  const broker = await startBroker(socket, options);
  t.after(() => broker.close());
  return { dir, socket };
}

async function register(t, socket, { provider, nativeId = randomUUID(), workspace = 'shared', cwd = '/a', token, waitsForInbox } = {}) {
  const incoming = [];
  const peer = await connectPeer(socket, async (method, message) => {
    assert.equal(method, 'deliver');
    incoming.push(message);
    return { state: 'accepted' };
  });
  t.after(() => peer.close());
  const session = await peer.request('register', { provider, nativeId, workspace, cwd, token, waitsForInbox });
  return { id: session.id, nativeId, incoming, peer };
}

async function eventually(probe) {
  for (let count = 0; count < 100; count += 1) {
    const result = await probe();
    if (result) return result;
    await delay(20);
  }
  assert.fail('The expected session or message did not arrive');
}

test('serve replaces a leftover socket, reports a running broker, and cleans up when its terminal closes', { timeout: 15_000 }, async (t) => {
  const { dir, socket } = await socketDirectory(t);
  const args = [entry, 'serve', '--socket', socket];
  async function serve() {
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => child.kill('SIGKILL'));
    assert.match(String((await once(child.stdout, 'data'))[0]), /is listening/);
    return child;
  }

  // A computer restart ends the broker without giving it time to remove its socket.
  const interrupted = await serve();
  interrupted.kill('SIGKILL');
  await once(interrupted, 'exit');
  assert.ok((await lstat(socket)).isSocket());

  const broker = await serve();
  const { stdout } = await exec(process.execPath, args);
  assert.match(stdout, new RegExp(`already running at ${socket} \\(version .+, process ${broker.pid}\\)`));

  broker.kill('SIGHUP');
  assert.deepEqual(await once(broker, 'exit'), [0, null]);
  assert.deepEqual(await readdir(dir), []);
});

test('serve fails when the process holding the socket does not answer', { timeout: 10_000 }, async (t) => {
  const { socket } = await socketDirectory(t);
  const holder = createSocketServer((client) => client.destroy());
  await new Promise((resolve) => holder.listen(socket, resolve));
  t.after(() => holder.close());
  await assert.rejects(exec(process.execPath, [entry, 'serve', '--socket', socket]), /is not usable .+ lsof -U/);
});

test('a broker that stops leaves a newer broker reachable', async (t) => {
  const { socket } = await socketDirectory(t);
  const older = await startBroker(socket);
  await unlink(socket);
  const newer = await startBroker(socket);
  t.after(() => newer.close());
  await older.close();
  const peer = await connectPeer(socket);
  t.after(() => peer.close());
  assert.equal((await peer.request('health', {})).pid, process.pid);
});

test('a broker that loses the socket path while starting yields to the new owner', async (t) => {
  const { socket } = await socketDirectory(t);
  const yielded = assert.rejects(startBroker(socket), { code: 'EADDRINUSE' });
  while (!existsSync(socket)) await nextLoop();
  await unlink(socket);
  const owner = await startBroker(socket);
  t.after(() => owner.close());
  await yielded;
});

test('broadcasts reach workspace peers, replies are private, and exact session IDs survive reconnect', async (t) => {
  const { socket } = await setup(t);
  const a = await register(t, socket, { provider: 'codex' });
  const b = await register(t, socket, { provider: 'claude', cwd: '/worktrees/feature' });
  const token = randomUUID();
  const c = await register(t, socket, { provider: 'codex', cwd: '/worktrees/review', token });
  const outside = await register(t, socket, { provider: 'claude', workspace: 'other' });
  const auth = await connectPeer(socket);
  t.after(() => auth.close());
  assert.equal((await auth.request('delegate', { token })).id, c.id);

  const query = 'Who owns the edits to src/router.ts in /worktrees/feature?';
  const sent = await a.peer.request('broadcast', { text: query, from: outside.id });
  assert.deepEqual(new Set(sent.recipients.map(({ id }) => id)), new Set([b.id, c.id]));
  await eventually(() => b.incoming[0] && c.incoming[0]);
  assert.equal(b.incoming[0].from, a.id);
  assert.equal(b.incoming[0].text, query);
  assert.equal(a.incoming.length, 0);
  assert.equal(outside.incoming.length, 0);
  await assert.rejects(outside.peer.request('reply', { messageId: sent.messageId, text: 'I own it' }), /unavailable/);
  await assert.rejects(a.peer.request('send', { sessionId: outside.id, text: 'Hello' }), /unavailable/);
  const handoff = await eventually(async () => {
    const status = await a.peer.request('status', { messageId: sent.messageId });
    if (status.deliveries[b.id].state === 'accepted') return status;
  });
  assert.deepEqual(handoff.replies, []);

  const response = await b.peer.request('reply', { messageId: sent.messageId, text: 'I own those edits.' });
  assert.deepEqual(response.recipients.map(({ id }) => id), [a.id]);
  await eventually(() => a.incoming[0]);
  assert.equal(a.incoming[0].replyTo, sent.messageId);
  assert.equal(a.incoming[0].from, b.id);
  const status = await a.peer.request('status', { messageId: sent.messageId });
  assert.equal(status.deliveries[b.id].state, 'accepted');
  assert.equal(status.replies[0].id, response.messageId);
  assert.deepEqual((await c.peer.request('status', { messageId: sent.messageId })).replies, []);

  await assert.rejects(register(t, socket, { provider: 'claude', nativeId: b.nativeId }), /already connected/);
  b.peer.close();
  await eventually(async () => !(await a.peer.request('list')).some(({ id }) => id === b.id));
  const resumed = await register(t, socket, { provider: 'claude', nativeId: b.nativeId });
  await auth.request('send', { sessionId: resumed.id, text: 'Please ping when you finish.' });
  await eventually(() => resumed.incoming[0]);
  assert.equal(resumed.id, b.id);
  assert.equal(resumed.incoming[0].from, c.id);
  assert.equal(c.incoming.length, 1);
});

test('a session can edit its own title and reveal it to its workspace peers', { timeout: 10_000 }, async (t) => {
  const { socket } = await setup(t);
  const token = randomUUID();
  const codex = await register(t, socket, { provider: 'codex', token });
  const claude = await register(t, socket, { provider: 'claude' });
  const outside = await register(t, socket, { provider: 'codex', workspace: 'other' });
  const client = new Client({ name: 'session-title-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [entry, '_mcp-codex', socket, token],
  }));

  const title = 'Reviewing the upstream pagination API';
  const result = await client.callTool({ name: 'set_session_title', arguments: { title } });
  assert.equal(result.structuredContent.id, codex.id);
  const ownRoster = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert.equal(ownRoster.structuredContent.session.title, title);
  const peers = await claude.peer.request('list');
  assert.equal(peers.find(({ id }) => id === codex.id).title, title);
  assert.equal(peers.find(({ id }) => id === claude.id).title, null);
  assert.equal((await outside.peer.request('list')).some(({ id }) => id === codex.id), false);

  const cleared = await client.callTool({ name: 'set_session_title', arguments: { title: null } });
  assert.equal(cleared.structuredContent.title, null);
  assert.equal((await claude.peer.request('list')).find(({ id }) => id === codex.id).title, null);
});

test('wake-hook messages expire at their deadline and cannot cross a registration change', async (t) => {
  let time = 0;
  const { socket } = await setup(t, { now: () => time });
  const sender = await register(t, socket, { provider: 'codex' });
  const previous = await register(t, socket, { provider: 'claude', waitsForInbox: true });
  const send = (text) => sender.peer.request('send', { sessionId: previous.id, text });
  const state = async (messageId) => (await sender.peer.request('status', { messageId })).deliveries[previous.id].state;
  const first = await send('This message is for the previous registration');
  previous.peer.close();
  await eventually(async () => (await sender.peer.request('list')).length === 1);
  assert.equal(await state(first.messageId), 'expired');

  const resumed = await register(t, socket, { provider: 'claude', nativeId: previous.nativeId, waitsForInbox: true });
  assert.equal((await resumed.peer.request('receive')).message, undefined);
  const second = await send('This message has a short delivery window');
  time = 30_000;
  assert.equal(await state(second.messageId), 'expired');
  assert.equal((await resumed.peer.request('receive')).message, undefined);
  const latest = await send('This message is for the current registration');
  assert.equal((await resumed.peer.request('receive')).message.id, latest.messageId);
  assert.equal(await state(latest.messageId), 'accepted');
});

test('queue and receive limits reject a whole broadcast before delivering to any peer', async (t) => {
  let time = 0;
  const { socket } = await setup(t, { now: () => time });
  const sender = await register(t, socket, { provider: 'codex' });
  const idle = await register(t, socket, { provider: 'claude', waitsForInbox: true });
  const free = await register(t, socket, { provider: 'codex' });
  const send = () => sender.peer.request('send', { sessionId: idle.id, text: 'A fixture update' });
  const broadcast = () => sender.peer.request('broadcast', { text: 'A workspace update' });
  for (let n = 0; n < 16; n += 1) await send();
  await assert.rejects(broadcast, /full inbox/);
  assert.equal(free.incoming.length, 0);
  for (let n = 0; n < 16; n += 1) await idle.peer.request('receive');
  for (let n = 16; n < 60; n += 1) {
    await send();
    await idle.peer.request('receive');
  }
  await assert.rejects(broadcast, /receive rate limit/);
  assert.equal(free.incoming.length, 0);
  time = 60_000;
  assert.equal((await broadcast()).recipients.length, 2);
  await eventually(() => free.incoming[0]);
  assert.ok((await idle.peer.request('receive')).message);
});

test('a reply chain stops at its limit and direct follow-ups still work', async (t) => {
  const { socket } = await setup(t);
  const a = await register(t, socket, { provider: 'codex' });
  const b = await register(t, socket, { provider: 'claude' });
  const send = () => a.peer.request('send', { sessionId: b.id, text: 'An independent request' });
  let { messageId } = await send();
  for (let n = 0; n < 8; n += 1) {
    const sender = n % 2 === 0 ? b : a;
    ({ messageId } = await sender.peer.request('reply', { messageId, text: 'An answer to the previous message' }));
  }
  await assert.rejects(b.peer.request('reply', { messageId, text: 'A further answer' }), /reply chain has reached/);
  assert.equal((await send()).recipients[0].id, b.id);
});

test('an oversized socket frame closes its connection and the broker remains available', { timeout: 5_000 }, async (t) => {
  const { socket } = await setup(t);
  const stream = createConnection(socket);
  t.after(() => stream.destroy());
  stream.on('error', () => {});
  const closed = new Promise((resolve) => stream.once('close', resolve));
  await once(stream, 'connect');
  stream.write(Buffer.alloc(MAX_FRAME_BYTES, ' '));
  await closed;
  const peer = await connectPeer(socket);
  t.after(() => peer.close());
  assert.equal((await peer.request('health')).protocol, 1);
});

test('the Claude wake hook takes a message once and the MCP tool replies to its exact sender', { timeout: 10_000 }, async (t) => {
  const { dir, socket } = await setup(t);
  const codex = await register(t, socket, { provider: 'codex' });
  const nativeId = randomUUID();
  const token = randomUUID();
  const sessionId = `claude:${nativeId}`;
  const path = join(dir, 'binding.json');
  await writeFile(path, JSON.stringify({ socketPath: socket, token, nativeId, workspace: 'shared', cwd: '/worktrees/claude' }));
  const env = { SESSION_MESSAGING_CLAUDE_BINDING: path };
  const transport = new StdioClientTransport({
    command: process.execPath, args: [entry, '_mcp-claude'], env,
  });
  const client = new Client({ name: 'wake-hook-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(transport);
  const title = 'Implementing the router';
  await client.callTool({ name: 'set_session_title', arguments: { title } });
  const roster = await client.callTool({ name: 'list_sessions', arguments: {} });
  assert.equal(roster.structuredContent.session.id, sessionId);
  assert.equal(roster.structuredContent.session.title, title);
  const { messageId } = await codex.peer.request('send', { sessionId, text: 'Do you own the file?' });
  assert.equal((await codex.peer.request('status', { messageId })).deliveries[sessionId].state, 'pending');
  const waiter = spawn(process.execPath, [entry, '_claude-wait'], { env, stdio: ['pipe', 'ignore', 'pipe'] });
  t.after(() => { if (waiter.exitCode === null) waiter.kill(); });
  waiter.stdin.end(JSON.stringify({ session_id: nativeId }));
  let reminder = '';
  waiter.stderr.on('data', (chunk) => { reminder += chunk; });
  const exit = await new Promise((resolve, reject) => {
    waiter.once('error', reject);
    waiter.once('close', resolve);
  });
  assert.equal(exit, 2);
  assert.match(reminder, /Do you own the file\?/);
  assert.equal(JSON.parse(reminder.split('\n')[1]).id, messageId);
  assert.equal((await codex.peer.request('status', { messageId })).deliveries[sessionId].state, 'accepted');
  const nextWaiter = await connectPeer(socket);
  t.after(() => nextWaiter.close());
  await nextWaiter.request('delegate', { token });
  assert.equal((await nextWaiter.request('receive')).message, undefined);
  const result = await client.callTool({ name: 'reply', arguments: { messageId, text: 'Yes, in my worktree.' } });
  assert.equal(result.isError, undefined);
  const reply = await eventually(() => codex.incoming[0]);
  assert.equal(reply.from, sessionId);
  assert.equal(reply.replyTo, messageId);
});

test('a shell join outlives the command and routes to the exact open native conversation', { timeout: 15_000 }, async (t) => {
  const { dir, socket } = await setup(t);
  const codexId = randomUUID();
  const claudeId = randomUUID();
  const appSocket = join(dir, 'app.sock');
  const appTarget = join(dir, 'native.sock');
  await symlink(appTarget, appSocket);
  const inbox = join(dir, 'inbox.sock');
  const sessionDir = join(dir, 'sessions');
  const sessionFile = join(sessionDir, `${process.pid}.json`);
  await mkdir(sessionDir);
  const record = { pid: process.pid, sessionId: claudeId, cwd: dir, startedAt: Date.now(), messagingSocketPath: inbox };
  await writeFile(sessionFile, JSON.stringify(record));

  const queued = [];
  const app = createHttpServer();
  const webSockets = new WebSocketServer({ server: app });
  let threadLoaded = true;
  webSockets.on('connection', (client) => {
    client.on('message', (data) => {
      const { id, method, params } = JSON.parse(data);
      let result = {};
      if (method === 'thread/loaded/list') result = { data: threadLoaded ? [codexId] : [] };
      if (method === 'thread/read') result = { thread: { id: codexId, cwd: dir } };
      if (method === 'thread/queue/add') {
        queued.push(params);
        result = { queuedSubmission: { id: params.clientUserMessageId } };
      }
      if (id) client.send(JSON.stringify({ id, result }));
    });
  });
  const received = [];
  const listener = createSocketServer((client) => {
    let data = '';
    client.setEncoding('utf8');
    client.on('data', (chunk) => { data += chunk; });
    client.on('end', () => received.push(JSON.parse(data)));
  });
  for (const [server, address] of [[app, appTarget], [listener, inbox]]) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(address, resolve);
    });
    t.after(() => server.close());
  }
  t.after(() => {
    for (const client of webSockets.clients) client.terminate();
    webSockets.close();
  });

  async function cli(env, ...args) {
    const { stdout } = await exec(process.execPath, [entry, ...args, '--socket', socket], { cwd: dir, env, timeout: 8_000 });
    return JSON.parse(stdout);
  }
  const codex = { CODEX_THREAD_ID: codexId };
  const claude = {
    CLAUDE_CONFIG_DIR: dir, CLAUDE_CODE_SESSION_ID: claudeId,
    CLAUDE_PID: String(process.pid), CLAUDE_CODE_MESSAGING_SOCKET: inbox,
  };
  const codexArgs = ['join', '--workspace', 'slices', '--label', 'implementation', '--codex-socket', appSocket];
  const beforeJoin = await cli(codex, 'doctor', '--codex-socket', appSocket, '--workspace', 'slices');
  assert.equal(beforeJoin.session.status, 'ready_to_join');
  assert.equal(beforeJoin.workspace, 'slices');
  assert.deepEqual(await cli({}, 'sessions', '--workspace', 'slices'), []);
  const [a, same, b] = await Promise.all([
    cli(codex, ...codexArgs), cli(codex, ...codexArgs), cli(claude, 'join', '--workspace', 'slices', '--label', 'review'),
  ]);
  assert.equal(a.id, `codex:${codexId}`);
  assert.deepEqual(same, a);
  assert.equal(b.id, `claude:${claudeId}`);
  const afterJoin = await cli(claude, 'doctor');
  assert.equal(afterJoin.session.id, b.id);
  assert.equal(afterJoin.session.status, 'registered');
  assert.equal(afterJoin.workspace, 'slices');
  await assert.rejects(cli(codex, 'join', '--workspace', 'other'), /already joined slices/);
  assert.equal((await cli(codex, 'leave')).left, true);
  assert.equal((await cli(codex, ...codexArgs)).id, a.id);
  await cli(claude, 'title', 'Reviewing an upstream contract');
  const roster = await cli(codex, 'sessions');
  assert.equal(roster.find(({ id }) => id === b.id).title, 'Reviewing an upstream contract');
  assert.equal((await cli(claude, 'title', '--clear')).title, null);
  assert.equal(queued.length, 0);
  assert.equal(received.length, 0);

  const { messageId } = await cli(codex, 'send', b.id, 'Can we change the signature?\nI own router.ts.');
  const delivery = await eventually(() => received[0]);
  assert.equal(delivery.type, 'user');
  const incoming = JSON.parse(delivery.message.content.split('\n')[1]);
  assert.equal(incoming.id, messageId);
  assert.equal(incoming.to, b.id);
  assert.match(incoming.text, /\nI own router\.ts/);
  assert.equal((await cli(codex, 'status', messageId)).deliveries[b.id].state, 'unknown');

  const reply = await cli(claude, 'reply', messageId, 'Yes. The upstream contract allows it.');
  const submission = await eventually(() => queued[0]);
  assert.equal(submission.threadId, codexId);
  assert.equal(submission.clientUserMessageId, reply.messageId);
  assert.equal(JSON.parse(submission.input[0].text.split('\n')[1]).replyTo, messageId);
  assert.deepEqual((await cli(claude, 'broadcast', 'The review is complete')).recipients.map(({ id }) => id), [a.id]);

  // Claude can change session IDs without exiting or rebinding its inbox.
  await writeFile(sessionFile, JSON.stringify({ ...record, sessionId: randomUUID() }));
  await eventually(async () => (await cli({}, 'sessions', '--workspace', 'slices')).length === 1);
  await assert.rejects(cli(codex, 'send', b.id, 'This must not reach the replacement'), /Recipient is unavailable/);
  assert.equal(received.length, 1);
  threadLoaded = false;
  await eventually(async () => (await cli({}, 'sessions', '--workspace', 'slices')).length === 0);
  await assert.rejects(cli(codex, ...codexArgs), /is not loaded/);
});
