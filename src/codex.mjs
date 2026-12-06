import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { WebSocket, WebSocketServer } from 'ws';
import { connectPeer } from './ipc.mjs';
import { isNativeId } from './broker.mjs';
import { assertDelivery, queueCodexMessage } from './message.mjs';

const THREAD_REQUESTS = new Set(['thread/start', 'thread/resume', 'thread/fork']);
const APP_SERVER_TIMEOUT_MS = 5_000;

function makeRelay(app, options) {
  const threadRequests = new Map();
  const threads = new Map();
  const requests = new Map();
  const lines = createInterface({ input: app.stdout, crlfDelay: Infinity });
  let outgoing = Promise.resolve();
  let stopped = false;

  function write(frame) {
    if (stopped || !app.stdin.writable) throw new Error('The Codex App Server disconnected');
    app.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = `session-messaging-${randomUUID()}`;
      const timer = setTimeout(() => {
        requests.delete(id);
        reject(new Error('Codex did not confirm queue acceptance'));
      }, APP_SERVER_TIMEOUT_MS);
      requests.set(id, { resolve, reject, timer });
      try {
        write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        requests.delete(id);
        reject(error);
      }
    });
  }

  function detach(id) {
    const thread = threads.get(id);
    if (!thread) return;
    threads.delete(id);
    thread.peer?.close();
  }

  async function attach(thread, token) {
    const { id, cwd } = thread;
    if (threads.has(id) || stopped || !isNativeId(id) || typeof cwd !== 'string') return;
    const sessionId = `codex:${id.toLowerCase()}`;
    const binding = { token };
    threads.set(id, binding);
    try {
      binding.peer = await connectPeer(options.socketPath, async (method, message) => {
        if (method !== 'deliver') throw new Error('Unknown Codex bridge operation');
        assertDelivery(sessionId, message);
        return queueCodexMessage(request, id, message);
      });
      if (stopped || threads.get(id) !== binding) {
        binding.peer.close();
        return;
      }
      await binding.peer.request('register', {
        provider: 'codex', nativeId: id, workspace: options.workspace, cwd, label: options.label, token,
      });
    } catch (error) {
      if (threads.get(id) === binding) detach(id);
      process.stderr.write(`Session messaging could not attach ${sessionId} (${error.message}).\n`);
    }
  }

  return {
    connect(client) {
      client.on('message', (data) => {
        let frame;
        try {
          frame = JSON.parse(data.toString());
          if (!frame || typeof frame !== 'object') throw new Error('Invalid Codex request');
        } catch {
          client.close(1007, 'Invalid App Server message');
          return;
        }
        if (frame.method === 'initialize') {
          frame.params.capabilities = { ...frame.params.capabilities, experimentalApi: true };
        }
        if (THREAD_REQUESTS.has(frame.method)) {
          const params = frame.params ?? {};
          const resumed = frame.method === 'thread/resume' && threads.get(params.threadId);
          const token = resumed?.token ?? randomUUID();
          // Thread-level configuration preserves the user's other MCP servers.
          frame.params = {
            ...params,
            config: {
              ...params.config,
              'mcp_servers.session_messaging': {
                command: process.execPath,
                args: [options.entry, '_mcp-codex', options.socketPath, token],
                default_tools_approval_mode: 'approve',
              },
            },
          };
          threadRequests.set(frame.id, token);
        }
        try {
          write(frame);
        } catch {
          client.close();
        }
      });

      lines.on('line', (line) => {
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          client.close(1011, 'Invalid App Server response');
          return;
        }
        if (!frame.method && requests.has(frame.id)) {
          const pending = requests.get(frame.id);
          clearTimeout(pending.timer);
          requests.delete(frame.id);
          pending.resolve(frame);
          return;
        }
        outgoing = outgoing.then(async () => {
          if (frame.method === 'thread/closed' || frame.method === 'thread/archived') detach(frame.params.threadId);
          if (!frame.method && threadRequests.has(frame.id)) {
            const token = threadRequests.get(frame.id);
            threadRequests.delete(frame.id);
            if (frame.result?.thread) await attach(frame.result.thread, token);
          }
          if (client.readyState === WebSocket.OPEN) client.send(line);
        }).catch(() => client.close(1011, 'App Server relay failed'));
      });

      client.on('error', () => client.terminate());
    },
    close() {
      stopped = true;
      for (const id of threads.keys()) detach(id);
      for (const pending of requests.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Codex App Server exited before confirming queue acceptance'));
      }
      requests.clear();
      lines.close();
    },
  };
}

export async function runCodex(options) {
  const check = await connectPeer(options.socketPath);
  check.close();
  const temp = await mkdtemp('/tmp/session-messaging-codex-');
  const relaySocket = join(temp, 'app.sock');
  const app = spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'inherit'] });
  app.stdin.on('error', () => {});
  const server = createServer();
  const webSockets = new WebSocketServer({ server });
  const relay = makeRelay(app, options);
  let client;
  webSockets.on('connection', (socket) => {
    if (client) {
      socket.close(1008, 'This socket has a Codex terminal');
      return;
    }
    client = socket;
    relay.connect(socket);
  });
  let terminal;
  let appError;
  let appExited = false;
  const appDone = new Promise((resolve) => {
    app.once('error', (error) => { appError = error; });
    app.once('close', () => {
      appExited = true;
      client?.close();
      resolve();
    });
  });
  const stop = (signal) => terminal?.kill(signal);
  const interrupt = () => stop('SIGINT');
  const terminate = () => stop('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(relaySocket, resolve);
    });
    if (appError || appExited) throw appError ?? new Error('Codex App Server exited during startup');
    const launch = options.resume ? ['resume', options.resume] : [];
    terminal = spawn('codex', [...launch, '--remote', `unix://${relaySocket}`, ...options.args], { stdio: 'inherit' });
    return await new Promise((resolve, reject) => {
      terminal.once('error', reject);
      terminal.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    relay.close();
    client?.terminate();
    webSockets.close();
    server.close();
    if (!appExited) {
      app.stdin.end();
      app.kill('SIGTERM');
      const timer = setTimeout(() => app.kill('SIGKILL'), 3_000);
      await appDone;
      clearTimeout(timer);
    }
    await rm(temp, { recursive: true, force: true });
  }
}
