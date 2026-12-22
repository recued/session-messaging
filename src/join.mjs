import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { checkPrivateDirectory, connectPeer, listenPrivateSocket, openPeer } from './ipc.mjs';
import { assertDelivery } from './message.mjs';
import { currentSession, localCodexSocket, openNativeReceiver } from './native.mjs';

const SESSION_OPERATIONS = new Set(['list_sessions', 'set_title', 'send', 'broadcast', 'reply', 'status']);
const CHECK_INTERVAL_MS = 2_000;
const JOIN_TIMEOUT_MS = 25_000;

function address(socketPath, identity) {
  const id = `${identity.provider}:${identity.nativeId}`;
  const key = createHash('sha256').update(basename(socketPath)).update('\0').update(id).digest('hex');
  return { id, path: join(dirname(socketPath), `j-${key.slice(0, 16)}`) };
}

async function control(socketPath, identity, method, params) {
  const local = address(socketPath, identity);
  let peer;
  try {
    checkPrivateDirectory(socketPath);
    peer = await connectPeer(local.path);
  } catch (error) {
    if (error.code === 'ENOENT' || ['ENOENT', 'ECONNREFUSED'].includes(error.cause?.code)) return undefined;
    throw error;
  }
  try {
    return await peer.request(method, { id: local.id, args: params });
  } finally {
    peer.close();
  }
}

export async function joinedCommand(socketPath, provider, method, params, optional = false) {
  let identity;
  try {
    identity = currentSession(provider);
  } catch (error) {
    if (optional && !provider) return undefined;
    throw error;
  }
  const response = identity && await control(socketPath, identity, method, params);
  if (!response && !optional) {
    throw new Error('Run session-messaging join from your Codex or Claude Code Bash command first');
  }
  return response;
}

async function startWorker(entry, options) {
  const worker = fork(entry, ['_join-worker'], {
    detached: true, execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let timer;
  try {
    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out joining the live session')), JOIN_TIMEOUT_MS);
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('The session receiver exited during startup')));
      worker.once('message', (response) => {
        if (response.session) {
          resolve(response.session);
        } else {
          const error = new Error(response.error);
          error.code = response.code;
          reject(error);
        }
      });
      worker.send(options, (error) => { if (error) reject(error); });
    });
    worker.unref();
    return result;
  } catch (error) {
    worker.kill();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function joinSession({ entry, socketPath, workspace, explicitWorkspace, label, provider, codexSocket }) {
  const identity = currentSession(provider);
  if (!identity) throw new Error('Run join from a Bash command in an open Codex or Claude Code session');
  if (codexSocket && identity.provider !== 'codex') throw new Error('--codex-socket applies to Codex sessions');
  function existing(session) {
    if (explicitWorkspace && session.workspace !== workspace) {
      throw new Error(`This session already joined ${session.workspace}. Run leave before changing workspaces.`);
    }
    return session;
  }
  const enrolled = await control(socketPath, identity, 'self');
  if (enrolled) return existing(enrolled);
  const check = await connectPeer(socketPath);
  check.close();
  const nativeSocket = identity.provider === 'codex' ? codexSocket ?? localCodexSocket() : undefined;
  try {
    return await startWorker(entry, { socketPath, identity, codexSocket: nativeSocket, workspace, label });
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      const joined = await control(socketPath, identity, 'self');
      if (joined) return existing(joined);
    }
    throw error;
  }
}

async function attach({ socketPath, identity, codexSocket, workspace, label }) {
  const local = address(socketPath, identity);
  const sockets = new Set();
  let broker;
  let native;
  let removeSocketFile;
  let timer;
  let stopped = false;

  function stop(replySocket) {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    broker?.close();
    native?.close();
    removeSocketFile?.();
    if (server.listening) server.close();
    for (const socket of sockets) {
      if (socket === replySocket) socket.setTimeout(1_000, () => socket.destroy());
      else socket.destroy();
    }
  }

  function monitor() {
    if (stopped) return;
    timer = setTimeout(async () => {
      try {
        await native.check();
        monitor();
      } catch {
        stop();
      }
    }, CHECK_INTERVAL_MS);
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    openPeer(socket, async (method, { id, args }) => {
      if (id !== local.id) throw new Error('This bridge connection belongs to another session');
      const session = await ready;
      if (stopped) throw new Error('The joined session has closed');
      if (method === 'leave') {
        stop(socket);
        return { sessionId: session.id, workspace: session.workspace, left: true };
      }
      await native.check();
      if (method === 'self') return (await broker.request('list_sessions')).session;
      if (!SESSION_OPERATIONS.has(method)) throw new Error('Unknown shell messaging operation');
      return broker.request(method, args);
    }, () => sockets.delete(socket));
  });

  const ready = (async () => {
    removeSocketFile = await listenPrivateSocket(server, local.path);
    native = await openNativeReceiver(identity, codexSocket, stop);
    broker = await connectPeer(socketPath, async (method, message) => {
      if (method !== 'deliver') throw new Error('Unknown joined session operation');
      assertDelivery(local.id, message);
      await native.check();
      return native.deliver(message);
    }, stop);
    if (stopped) {
      broker.close();
      native.close();
      throw new Error('The native session closed while joining');
    }
    return broker.request('register', {
      provider: identity.provider, nativeId: identity.nativeId, workspace, label, cwd: native.cwd,
    });
  })();
  try {
    const session = await ready;
    monitor();
    return { session, stop };
  } catch (error) {
    stop();
    throw error;
  }
}

export function runJoinWorker() {
  if (!process.send) throw new Error('Use session-messaging join to start a receiver');
  process.once('message', async (options) => {
    let attached;
    let response;
    try {
      attached = await attach(options);
      response = { session: attached.session };
    } catch (error) {
      response = { error: error.message, code: error.code };
    }
    if (!process.connected) {
      attached?.stop();
      return;
    }
    if (attached) {
      process.once('SIGTERM', attached.stop);
      process.once('SIGINT', attached.stop);
    }
    process.send(response, (error) => {
      if (error) attached?.stop();
      if (process.connected) process.disconnect();
    });
  });
}
