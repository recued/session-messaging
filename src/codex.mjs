import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import manifest from '../package.json' with { type: 'json' };

const TIMEOUT_MS = 5_000;
const run = promisify(execFile);

export const codexHome = () => resolve(process.env.CODEX_HOME ?? join(homedir(), '.codex'));

async function daemonSocket() {
  try {
    const { stdout } = await run('codex', ['app-server', 'daemon', 'version'], { timeout: TIMEOUT_MS });
    const { status, socketPath } = JSON.parse(stdout);
    return status === 'running' ? { path: socketPath } : {};
  } catch (error) {
    return { missing: error.code === 'ENOENT' };
  }
}

async function connect(path) {
  // The daemon can publish an alias to a shorter socket path.
  const target = realpathSync(path);
  const ws = new WebSocket('ws://localhost/', { createConnection: () => createConnection(target), handshakeTimeout: TIMEOUT_MS });
  const pending = new Map();
  let sequence = 0;
  let failure = new Error('Codex closed the connection');
  ws.on('error', (error) => { failure = error; });
  ws.on('close', () => { for (const { reject } of pending.values()) reject(failure); });
  ws.on('message', (data) => {
    const frame = JSON.parse(data);
    if (frame.method) return;
    if (frame.error) pending.get(frame.id)?.reject(new Error(frame.error.message));
    else pending.get(frame.id)?.resolve(frame.result);
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('close', () => reject(failure));
  });

  function request(method, params) {
    const id = `session-messaging-${++sequence}`;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error(`Codex did not answer ${method}`)), TIMEOUT_MS);
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    return promise.finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
  }

  await request('initialize', {
    clientInfo: { name: 'session_messaging', version: manifest.version }, capabilities: { experimentalApi: true },
  });
  ws.send(JSON.stringify({ method: 'initialized' }));
  return { request, close: () => ws.terminate() };
}

function sessionOf({ status, value, reason }) {
  if (status === 'rejected') throw reason;
  const { thread } = value;
  if (typeof thread?.cwd !== 'string') throw new Error('its record has no cwd');
  return {
    client: 'codex', clientName: 'Codex', id: thread.id, cwd: thread.cwd, name: thread.name ?? thread.preview,
    busy: thread.status?.type === 'active',
    scripted: Boolean(thread.ephemeral || thread.parentThreadId || thread.source === 'exec' || thread.source?.subAgent),
  };
}

export async function codexSessions(socketPath) {
  const { path, missing } = socketPath ? { path: resolve(socketPath) } : await daemonSocket();
  if (missing) return { sessions: [], notes: [] };
  if (!path) return { sessions: [], notes: ['Codex sessions are not listed. No Codex daemon is running, or the sandbox of this shell blocked it. For another local App Server, pass --codex-socket PATH.'] };
  let connection;
  try {
    connection = await connect(path);
    const { data } = await connection.request('thread/loaded/list', {});
    const threads = await Promise.allSettled(data.map((threadId) => connection.request('thread/read', { threadId })));
    const sessions = [];
    const notes = [];
    for (const [index, thread] of threads.entries()) {
      try {
        sessions.push(sessionOf(thread));
      } catch (error) {
        notes.push(`Codex thread ${data[index]} is not listed: ${error.message}.`);
      }
    }
    return { sessions, notes, connection };
  } catch (error) {
    connection?.close();
    return { sessions: [], notes: [`Codex sessions are not listed: ${error.message}.`] };
  }
}

// Finds a thread's log by its ID or by the end of it. Codex compresses the logs of closed threads.
export function codexLog(id) {
  const directory = join(codexHome(), 'sessions');
  const name = existsSync(directory) && readdirSync(directory, { recursive: true })
    .find((file) => file.endsWith(`${id}.jsonl`) || file.endsWith(`${id}.jsonl.zst`));
  return name ? { id: /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl/.exec(name)[1], path: join(directory, name) } : undefined;
}

// Codex keeps queued messages itself. A closed thread reads them when it is opened again.
export async function sendToCodex(connection, threadId, content) {
  if (connection) {
    const input = [{ type: 'text', text: content, text_elements: [] }];
    await connection.request('thread/queue/add', { threadId, clientUserMessageId: randomUUID(), input });
  } else {
    // The default error repeats the whole command, and with it the message.
    await run('codex', ['queue', '--thread', threadId, '--message', content], { timeout: TIMEOUT_MS })
      .catch(({ code, stderr }) => { throw new Error(stderr?.trim() || `codex queue failed (${code})`); });
  }
  return 'queued';
}
