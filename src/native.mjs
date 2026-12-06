import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import manifest from '../package.json' with { type: 'json' };
import { isNativeId } from './broker.mjs';
import { messageContent, queueCodexMessage } from './message.mjs';

const NATIVE_TIMEOUT_MS = 3_000;

function socketFile(path) {
  const info = lstatSync(path);
  if (!info.isSocket() || info.uid !== process.getuid()) {
    throw new Error('Expected a native Unix socket owned by your user');
  }
  return { dev: info.dev, ino: info.ino };
}

function claudeRecord({ sessionFile, pid, inbox }) {
  process.kill(pid, 0);
  const record = JSON.parse(readFileSync(sessionFile, 'utf8'));
  if (record.pid !== pid || record.messagingSocketPath !== inbox || !isNativeId(record.sessionId)) {
    throw new Error('Claude Code’s live session record does not match its inbox');
  }
  return record;
}

export function currentProvider(provider) {
  if (provider !== undefined && !['codex', 'claude'].includes(provider)) throw new Error('--provider expects codex or claude');
  const { CODEX_THREAD_ID, CLAUDE_PID, CLAUDE_CODE_MESSAGING_SOCKET, CLAUDE_CODE_SESSION_ID } = process.env;
  const inClaude = CLAUDE_PID || CLAUDE_CODE_SESSION_ID || CLAUDE_CODE_MESSAGING_SOCKET;
  if (!provider && CODEX_THREAD_ID && inClaude) {
    throw new Error('Both native environments are present. Pass --provider codex or --provider claude.');
  }
  return provider ?? (CODEX_THREAD_ID ? 'codex' : inClaude ? 'claude' : undefined);
}

export function currentSession(option) {
  const provider = currentProvider(option);
  const { CODEX_THREAD_ID, CLAUDE_PID, CLAUDE_CODE_MESSAGING_SOCKET, CLAUDE_CODE_SESSION_ID } = process.env;
  if (provider === 'codex') {
    if (!isNativeId(CODEX_THREAD_ID)) throw new Error('Run this command from Codex Bash with CODEX_THREAD_ID available');
    return { provider: 'codex', nativeId: CODEX_THREAD_ID.toLowerCase() };
  }
  if (!provider) return undefined;

  const pid = Number(CLAUDE_PID);
  const inbox = CLAUDE_CODE_MESSAGING_SOCKET;
  if (!Number.isSafeInteger(pid) || pid < 1 || !inbox) {
    throw new Error('Run this command from Claude Code Bash with an active peer inbox');
  }
  const sessionFile = resolve(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'sessions', `${pid}.json`);
  const route = { pid, inbox, sessionFile };
  const record = claudeRecord(route);
  if (CLAUDE_CODE_SESSION_ID && record.sessionId !== CLAUDE_CODE_SESSION_ID) {
    throw new Error('Claude Code changed conversations. Run the command in the current conversation.');
  }
  return {
    provider: 'claude', nativeId: record.sessionId.toLowerCase(), ...route,
    socketFile: socketFile(inbox), startedAt: record.startedAt,
  };
}

export function localCodexSocket() {
  let socketPath;
  try {
    const daemon = JSON.parse(execFileSync('codex', ['app-server', 'daemon', 'version'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: NATIVE_TIMEOUT_MS,
    }));
    if (daemon.status === 'running') socketPath = daemon.socketPath;
  } catch {
    // An existing thread can also be hosted by a separate local App Server.
  }
  if (!socketPath) throw new Error('No running Codex daemon was found. For a separate local App Server, pass --codex-socket PATH.');
  return resolve(socketPath);
}

async function openCodex({ nativeId }, socketPath, onClose) {
  // The Codex daemon can publish an alias to a shorter Unix socket path.
  const target = realpathSync(socketPath);
  socketFile(target);
  const ws = new WebSocket('ws://localhost/', {
    createConnection: () => createConnection(target),
    handshakeTimeout: NATIVE_TIMEOUT_MS,
  });
  const pending = new Map();
  let sequence = 0;
  ws.on('error', () => ws.terminate());
  ws.once('close', () => {
    for (const request of pending.values()) request.reject(new Error('The Codex App Server disconnected'));
    onClose();
  });
  ws.on('message', (data) => {
    try {
      const frame = JSON.parse(data.toString());
      if (!frame.method) pending.get(frame.id)?.resolve(frame);
    } catch {
      ws.terminate();
    }
  });

  function request(method, params) {
    const id = `session-messaging-${++sequence}`;
    let timer;
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) throw new Error('The Codex App Server disconnected');
      pending.set(id, { resolve, reject });
      timer = setTimeout(() => reject(new Error(`Codex timed out responding to ${method}`)), NATIVE_TIMEOUT_MS);
      ws.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) reject(error);
      });
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(id);
    });
  }

  async function result(method, params) {
    const frame = await request(method, params);
    if (frame.error) throw new Error(frame.error.message || `Codex rejected ${method}`);
    return frame.result;
  }

  async function check() {
    const loaded = await result('thread/loaded/list', {});
    if (!loaded?.data?.includes(nativeId)) {
      throw new Error(`Codex thread ${nativeId} is not loaded on ${socketPath}`);
    }
  }

  try {
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('close', () => reject(new Error(`Could not connect to the Codex App Server at ${socketPath}`)));
    });
    await result('initialize', {
      clientInfo: { name: 'session_messaging', version: manifest.version },
      capabilities: { experimentalApi: true },
    });
    ws.send(JSON.stringify({ method: 'initialized' }));
    await check();
    const { thread } = await result('thread/read', { threadId: nativeId });
    if (thread?.id !== nativeId || typeof thread.cwd !== 'string') throw new Error('Codex returned an invalid thread identity');
    return {
      cwd: thread.cwd,
      check,
      deliver: (message) => queueCodexMessage(request, nativeId, message),
      close: () => ws.terminate(),
    };
  } catch (error) {
    ws.terminate();
    throw error;
  }
}

function openClaude(identity) {
  function check() {
    const record = claudeRecord(identity);
    const current = socketFile(identity.inbox);
    if (record.sessionId.toLowerCase() !== identity.nativeId || record.startedAt !== identity.startedAt ||
        current.dev !== identity.socketFile.dev || current.ino !== identity.socketFile.ino) {
      throw new Error('The joined Claude Code conversation has closed');
    }
    return record;
  }

  function deliver(message) {
    // Claude Code's current inbox wire format. This local peer carries no own-child credential.
    const frame = { type: 'user', message: { role: 'user', content: messageContent(message) } };
    const socket = createConnection(identity.inbox);
    return new Promise((resolve, reject) => {
      socket.setTimeout(NATIVE_TIMEOUT_MS, () => reject(new Error('The Claude Code inbox timed out')));
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('The Claude Code inbox closed during delivery')));
      socket.once('connect', () => {
        try {
          check();
          socket.end(`${JSON.stringify(frame)}\n`);
        } catch (error) {
          reject(error);
        }
      });
      socket.once('finish', () => resolve({
        state: 'unknown', detail: 'Written to Claude Code’s inbox. Receipt by the conversation is unconfirmed.',
      }));
    }).finally(() => socket.destroy());
  }

  return { cwd: check().cwd, check, deliver, close() {} };
}

export async function openNativeReceiver(identity, codexSocket, onClose) {
  return identity.provider === 'codex' ? openCodex(identity, codexSocket, onClose) : openClaude(identity);
}
