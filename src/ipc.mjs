import { randomBytes } from 'node:crypto';
import { linkSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const REQUEST_TIMEOUT_MS = 8_000;
const CONNECT_TIMEOUT_MS = 3_000;
const SETTLE_MS = 100;
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_REQUESTS = 64;

export class RemoteError extends Error {}

export function checkPrivateDirectory(socketPath) {
  const parent = dirname(socketPath);
  const info = lstatSync(parent);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error(`The bridge socket needs a private directory owned by your user: ${parent}`);
  }
}

// Tools such as lsof show a server under the name it was bound to, which starts with this.
export function bindPrefix(socketPath) {
  return join(dirname(socketPath), basename(socketPath).slice(0, -5));
}

// Listens at socketPath and returns a function that removes the socket file again.
//
// The server binds a temporary name, then claims the real one with a hard link, which fails if
// the name is taken. A socket at the real path is therefore either listening or left over, and
// processes that start together cannot both claim it. Closing a server deletes the name it was
// bound to, so with a temporary name it cannot delete the socket of a process that came later.
export async function listenPrivateSocket(server, socketPath) {
  const maxPathBytes = process.platform === 'darwin' ? 103 : 107;
  const temporary = `${bindPrefix(socketPath)}.${randomBytes(3).toString('base64url')}`;
  if ([socketPath, temporary].some((path) => Buffer.byteLength(path) > maxPathBytes)) {
    throw new Error('Unix socket path is too long. Choose a shorter socket directory.');
  }
  checkPrivateDirectory(socketPath);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(temporary, resolve);
  });
  const own = lstatSync(temporary);
  try {
    do {
      await claimPath(temporary, socketPath);
      // A process that found the previous socket left over may be about to delete it, and would
      // delete this one instead. Give it time to finish, then make sure the path is still ours.
      await delay(SETTLE_MS);
    } while (!isAtPath(socketPath, own));
  } catch (error) {
    server.close();
    throw error;
  }
  unlinkSync(temporary);
  return () => removeSocket(socketPath, own);
}

async function claimPath(temporary, socketPath) {
  for (;;) {
    try {
      linkSync(temporary, socketPath);
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await removeStaleSocket(socketPath);
  }
}

function isAtPath(socketPath, { dev, ino }) {
  const current = lstatSync(socketPath, { throwIfNoEntry: false });
  return current?.dev === dev && current.ino === ino;
}

function removeSocket(socketPath, info) {
  try {
    if (isAtPath(socketPath, info)) unlinkSync(socketPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function removeStaleSocket(socketPath) {
  let old;
  try {
    old = lstatSync(socketPath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!old.isSocket() || old.uid !== process.getuid()) {
    throw new Error(`Expected a socket owned by your user at ${socketPath}`);
  }
  try {
    const probe = await connectSocket(socketPath);
    probe.destroy();
    const error = new Error(`Session messaging is already running at ${socketPath}`);
    error.code = 'EADDRINUSE';
    throw error;
  } catch (error) {
    if (error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT') throw error;
  }
  removeSocket(socketPath, old);
}

// Requests run in either direction over the same private Unix socket.
export function openPeer(socket, handle, onClose = () => {}) {
  const pending = new Map();
  let nextId = 0;
  let closed = false;
  let incoming = 0;
  let parts = [];
  let bytes = 0;

  function write(frame) {
    if (closed || socket.destroyed) throw new Error('The bridge connection closed');
    const data = Buffer.from(`${JSON.stringify(frame)}\n`);
    if (data.length > MAX_FRAME_BYTES) throw new Error('The bridge frame exceeds the socket size limit');
    if (socket.writableLength + data.length > MAX_FRAME_BYTES) {
      socket.destroy();
      throw new Error('The bridge connection exceeded its write buffer');
    }
    socket.write(data);
  }

  function respond(id, response) {
    if (closed || socket.destroyed) return;
    try {
      write({ id, ...response });
    } catch (error) {
      try { write({ id, error: error.message }); }
      catch { socket.destroy(); }
    }
  }

  function finish() {
    if (closed) return;
    closed = true;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error('The bridge connection closed before it replied'));
    }
    pending.clear();
    parts = [];
    onClose();
  }

  async function onFrame(line) {
    let frame;
    try {
      frame = JSON.parse(line);
      if (!frame || !Number.isSafeInteger(frame.id)) throw new Error('Invalid bridge frame');
    } catch {
      socket.destroy();
      return;
    }
    if (typeof frame.method === 'string') {
      if (incoming >= MAX_REQUESTS) {
        respond(frame.id, { error: 'The bridge connection has too many pending requests' });
        return;
      }
      incoming += 1;
      try {
        respond(frame.id, { result: await handle(frame.method, frame.params ?? {}) });
      } catch (error) {
        respond(frame.id, { error: error.message });
      } finally {
        incoming -= 1;
      }
      return;
    }
    const waiting = pending.get(frame.id);
    if (!waiting) return;
    clearTimeout(waiting.timer);
    pending.delete(frame.id);
    if (typeof frame.error === 'string') waiting.reject(new RemoteError(frame.error));
    else waiting.resolve(frame.result);
  }

  socket.on('error', () => socket.destroy());
  socket.on('close', finish);
  socket.on('data', (chunk) => {
    let start = 0;
    while (start < chunk.length && !socket.destroyed) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      bytes += part.length;
      if (bytes >= MAX_FRAME_BYTES) {
        socket.destroy();
        return;
      }
      parts.push(part);
      if (newline === -1) return;
      const line = Buffer.concat(parts, bytes).toString('utf8');
      parts = [];
      bytes = 0;
      void onFrame(line);
      start = newline + 1;
    }
  });

  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        if (pending.size >= MAX_REQUESTS) throw new Error('The bridge connection has too many pending requests');
        const id = ++nextId;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`The bridge timed out waiting for ${method}`));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer });
        try {
          write({ id, method, params });
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    close() {
      socket.destroy();
    },
  };
}

async function connectSocket(socketPath) {
  const socket = createConnection(socketPath);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out connecting to ${socketPath}`)), CONNECT_TIMEOUT_MS);
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function connectPeer(socketPath, handle = async () => {}, onClose) {
  const socket = await connectSocket(socketPath).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
      throw new Error(`Session messaging is unavailable at ${socketPath}. Start session-messaging serve.`, { cause: error });
    }
    throw error;
  });
  return openPeer(socket, handle, onClose);
}
