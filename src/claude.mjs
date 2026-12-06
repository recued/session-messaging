import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isNativeId } from './broker.mjs';
import { connectPeer } from './ipc.mjs';
import { makeMcp, startMcp } from './mcp.mjs';
import { assertDelivery, messageContent } from './message.mjs';

const BINDING_ENV = 'SESSION_MESSAGING_CLAUDE_BINDING';
const MCP_STARTUP_GRACE_MS = 60_000;

async function readBinding() {
  const path = process.env[BINDING_ENV];
  if (!path) throw new Error('Open Claude Code through session-messaging claude to join a workspace');
  return JSON.parse(await readFile(path, 'utf8'));
}

async function hookInput() {
  let stdin = '';
  for await (const chunk of process.stdin) stdin += chunk;
  return JSON.parse(stdin);
}

export async function updateClaudeBinding() {
  if (!process.env[BINDING_ENV]) return;
  const { session_id: nativeId, cwd } = await hookInput();
  if (!isNativeId(nativeId) || typeof cwd !== 'string') throw new Error('Claude Code did not supply a valid session identity');
  const binding = await readBinding();
  if (binding.nativeId === nativeId && binding.cwd === cwd) return;
  const path = process.env[BINDING_ENV];
  const tmp = join(dirname(path), `binding-${randomUUID()}.json`);
  await writeFile(tmp, JSON.stringify({ ...binding, nativeId, cwd }), { mode: 0o600 });
  await rename(tmp, path);
}

export async function waitForClaudeMessage() {
  if (!process.env[BINDING_ENV]) return;
  const { session_id: nativeId } = await hookInput();
  if (!isNativeId(nativeId)) return;
  const sessionId = `claude:${nativeId.toLowerCase()}`;
  const binding = await readBinding();
  let peer;
  try {
    // SessionStart hooks can run before the MCP tool server has registered.
    const deadline = Date.now() + MCP_STARTUP_GRACE_MS;
    while (Date.now() < deadline) {
      try {
        peer ??= await connectPeer(binding.socketPath);
        const session = await peer.request('delegate', { token: binding.token });
        if (session.id === sessionId) break;
        peer.close();
        peer = undefined;
      } catch {
        peer?.close();
        peer = undefined;
      }
      await delay(500);
    }
    while (peer) {
      const { listening, message } = await peer.request('receive');
      if (!listening) return;
      if (message) {
        assertDelivery(sessionId, message);
        if ((await readBinding()).nativeId.toLowerCase() !== nativeId.toLowerCase()) return;
        process.stderr.write(`${messageContent(message)}\n`);
        // Claude's asyncRewake hook treats exit 2 as a reminder and wakes the session.
        process.exitCode = 2;
        return;
      }
      await delay(500);
    }
  } catch {
    // A closed or rebound session releases its waiter. The next hook can rejoin.
  } finally {
    peer?.close();
  }
}

export async function serveClaudeTools() {
  await readBinding();
  let active;
  let peer;
  let refresh = Promise.resolve();
  let closed = false;
  let timer;

  function synchronize() {
    const next = refresh.then(async () => {
      if (closed) throw new Error('Claude Code disconnected');
      const binding = await readBinding();
      if (!peer) {
        const connection = await connectPeer(binding.socketPath, undefined, () => {
          if (peer === connection) {
            peer = undefined;
            active = undefined;
          }
        });
        if (closed) {
          connection.close();
          throw new Error('Claude Code disconnected');
        }
        peer = connection;
      }
      if (active?.id !== `claude:${binding.nativeId.toLowerCase()}` || active.cwd !== binding.cwd) {
        active = await peer.request('register', {
          provider: 'claude', nativeId: binding.nativeId, cwd: binding.cwd, workspace: binding.workspace, label: binding.label,
          token: binding.token, waitsForInbox: true,
        });
      }
      return peer;
    });
    refresh = next.catch(() => {});
    return next;
  }

  const server = makeMcp(async (method, params) => {
    const connection = await synchronize();
    return connection.request(method, params);
  });
  server.oninitialized = () => {
    const update = () => synchronize().catch(() => {});
    update();
    timer = setInterval(update, 1_000);
    timer.unref();
  };
  server.onclose = () => {
    closed = true;
    clearInterval(timer);
    peer?.close();
  };
  await startMcp(server);
}

export async function runClaude(options) {
  const nonInteractive = new Set(['-p', '--print', '--bg', '--background', '--desktop', '--cloud', '--remote']);
  if (options.args.some((arg) => nonInteractive.has(arg.split('=')[0]))) {
    throw new Error('Session messaging requires an interactive local Claude Code session');
  }
  const check = await connectPeer(options.socketPath);
  check.close();
  const dir = await mkdtemp('/tmp/session-messaging-claude-');
  const path = join(dir, 'binding.json');
  const nativeId = options.resume ?? randomUUID();
  const args = [
    ...options.args,
    options.resume ? '--resume' : '--session-id', nativeId,
    '--plugin-dir', options.root,
  ];
  let terminal;
  const interrupt = () => terminal?.kill('SIGINT');
  const terminate = () => terminal?.kill('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    await writeFile(path, JSON.stringify({
      socketPath: options.socketPath, workspace: options.workspace, label: options.label, cwd: process.cwd(), nativeId,
      token: randomUUID(),
    }), { mode: 0o600 });
    terminal = spawn('claude', args, {
      stdio: 'inherit',
      env: { ...process.env, [BINDING_ENV]: path, SESSION_MESSAGING_NODE: process.execPath },
    });
    return await new Promise((resolve, reject) => {
      terminal.once('error', reject);
      terminal.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    await rm(dir, { recursive: true, force: true });
  }
}
