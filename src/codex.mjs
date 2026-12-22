import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { version } from './manifest.mjs';

const TIMEOUT_MS = 5_000;
const run = promisify(execFile);

export const codexHome = () => resolve(process.env.CODEX_HOME ?? join(homedir(), '.codex'));

// Codex ends its errors with the number of the operating system's error. A sandbox refuses the
// operation (1, 13) or makes the file system read-only (30).
const isBlocked = (stderr) => /\(os error (1|13|30)\)/.test(stderr);
const NOT_RUNNING = 'No Codex sessions are listed: the Codex daemon is not running. Codex 0.157 or newer starts it with the first session.';
const BLOCKED = 'Codex sessions are not listed: the sandbox of this shell blocks the connection. Run the command outside the sandbox.';

// Returns the daemon's socket, or the reason why there is none. Having no daemon is normal while no
// Codex session is open, so that is only a hint.
async function daemonSocket() {
  try {
    const { stdout } = await run('codex', ['app-server', 'daemon', 'version'], { timeout: TIMEOUT_MS });
    const { status, socketPath } = JSON.parse(stdout);
    return status === 'running' ? { path: socketPath } : { hint: NOT_RUNNING };
  } catch ({ code, killed, stderr = '', message }) {
    if (code === 'ENOENT') return {}; // Codex is not installed.
    if (isBlocked(stderr)) return { note: BLOCKED };
    // Versions without a daemon do not know the command, and exit with code 2.
    if (code === 2 || /\(os error (2|61|111)\)/.test(stderr)) return { hint: NOT_RUNNING };
    const reason = killed ? 'the daemon did not answer' : (stderr.trim() || message).split('\n')[0];
    return { note: `Codex sessions are not listed: ${reason}` };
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
    clientInfo: { name: 'session_messaging', version }, capabilities: { experimentalApi: true },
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
  const { path, note, hint } = socketPath ? { path: resolve(socketPath) } : await daemonSocket();
  if (!path) return { sessions: [], notes: note ? [note] : [], hint };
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
    return { sessions: [], notes: [error.code === 'EPERM' || error.code === 'EACCES' ? BLOCKED : `Codex sessions are not listed: ${error.message}.`] };
  }
}

// Finds a thread's log by its ID or by the end of it. Codex compresses the logs of closed threads.
export function codexLog(id) {
  const directory = join(codexHome(), 'sessions');
  const name = existsSync(directory) && readdirSync(directory, { recursive: true })
    .find((file) => file.endsWith(`${id}.jsonl`) || file.endsWith(`${id}.jsonl.zst`));
  return name ? { id: /([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl/.exec(name)[1], path: join(directory, name) } : undefined;
}

// Returns what an entry of a log says and does. Codex edits files with patches, which can be part of
// a longer command.
export function codexWork({ type, payload }) {
  if (type !== 'response_item') return [];
  if (payload.type === 'message') return payload.role === 'developer' ? [] : (payload.content ?? []).map(({ text }) => ({ sign: 'mentioned', text }));
  const text = payload.input ?? payload.arguments;
  if (typeof text !== 'string') return [];
  const patched = [...text.matchAll(/\*\*\* (?:Update|Add|Delete) File: (.+?)(?=\\n|\n|$)/g)];
  return [{ sign: 'used', text }, ...patched.map(([, path]) => ({ sign: 'edited', path, text }))];
}

// Codex keeps queued messages itself. A closed thread reads them when it is opened again.
export async function sendToCodex(connection, threadId, content) {
  if (connection) {
    const input = [{ type: 'text', text: content, text_elements: [] }];
    await connection.request('thread/queue/add', { threadId, clientUserMessageId: randomUUID(), input });
  } else {
    // The default error repeats the whole command, and with it the message.
    await run('codex', ['queue', '--thread', threadId, '--message', content], { timeout: TIMEOUT_MS }).catch(({ code, stderr = '' }) => {
      if (isBlocked(stderr)) throw Object.assign(new Error('codex queue was blocked'), { code: 'EPERM' });
      throw new Error(code === 'ENOENT' ? 'the codex command was not found' : stderr.trim() || `codex queue failed (${code})`);
    });
  }
  return 'queued';
}
