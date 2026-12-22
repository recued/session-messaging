import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { listenPrivateSocket, openPeer, RemoteError } from './ipc.mjs';

export const defaultSocket = join(homedir(), '.session-messaging', 'bridge.sock');
export const MAX_SESSION_TITLE_LENGTH = 120;
const MAX_MESSAGES = 2_000;
const MAX_BODY = 8_000;
const MAX_HISTORY_BYTES = 1_048_576;
const MAX_SESSIONS = 48;
const MAX_CONNECTIONS = 256;
const MAX_PENDING = 16;
const INBOX_TTL_MS = 30_000;
const RATE_WINDOW_MS = 60_000;
const MAX_OUTGOING_PER_WINDOW = 120;
const MAX_INCOMING_PER_WINDOW = 60;
const MAX_REPLY_DEPTH = 8;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function isNativeId(value) {
  return typeof value === 'string' && UUID.test(value);
}

function requiredText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(`${field} must contain between 1 and ${max} characters`);
  }
  return value;
}

function publicSession({ id, workspace, cwd, label, title }) {
  return { id, workspace, cwd, label, title };
}

function createDirectory(now) {
  const sessions = new Map();
  const delegates = new Map();
  const messages = new Map();
  let historyBytes = 0;

  function finishDelivery(recipient, id, result) {
    const record = recipient.pending.get(id);
    if (!record) return;
    recipient.pending.delete(id);
    record.pendingCount -= 1;
    record.deliveries[recipient.id] = result;
  }

  function expireInbox(session, time) {
    if (!session.waitsForInbox) return;
    for (const [id, record] of session.pending) {
      if (record.expiresAt > time) break;
      finishDelivery(session, id, { state: 'expired', detail: 'The wake hook did not claim the message within 30 seconds' });
    }
  }

  function reserveHistory(bytes) {
    if (messages.size < MAX_MESSAGES && historyBytes + bytes <= MAX_HISTORY_BYTES) return;
    const evicted = [];
    let keptBytes = historyBytes;
    for (const [id, record] of messages) {
      if (record.pendingCount) continue;
      evicted.push(id);
      keptBytes -= record.bytes;
      if (messages.size - evicted.length < MAX_MESSAGES && keptBytes + bytes <= MAX_HISTORY_BYTES) {
        for (const evictedId of evicted) messages.delete(evictedId);
        historyBytes = keptBytes;
        return;
      }
    }
    throw new Error('The broker has reached its pending message capacity');
  }

  function traffic(session, time) {
    if (time - session.traffic.since >= RATE_WINDOW_MS) session.traffic = { since: time, outgoing: 0, incoming: 0 };
    return session.traffic;
  }

  function listWorkspace(workspace) {
    return [...sessions.values()].filter((session) => session.workspace === workspace).map(publicSession);
  }

  function disconnect(connection) {
    const session = connection.session;
    if (session?.receiver === connection) session.receiver = undefined;
    if (session?.owner !== connection) return;
    for (const id of session.pending.keys()) {
      finishDelivery(session, id, session.waitsForInbox
        ? { state: 'expired', detail: 'The recipient left before its wake hook claimed the message' }
        : { state: 'unknown', detail: 'The recipient disconnected before confirming the handoff' });
    }
    sessions.delete(session.id);
    if (session.token) delegates.delete(session.token);
  }

  function register(connection, params) {
    if (!['codex', 'claude'].includes(params.provider) || !isNativeId(params.nativeId)) {
      throw new Error('Registration requires a provider and native session UUID');
    }
    const id = `${params.provider}:${params.nativeId.toLowerCase()}`;
    const current = sessions.get(id);
    if (current && current.owner !== connection) throw new Error(`Session ${id} is already connected`);
    if (connection.session && connection.session.owner !== connection) throw new Error('This connection already belongs to a session');
    if (!connection.session && sessions.size >= MAX_SESSIONS) throw new Error('The broker has reached its live session capacity');
    const workspace = requiredText(params.workspace, 'Workspace', 1_024);
    const session = {
      id,
      workspace,
      cwd: requiredText(params.cwd, 'Working directory', 4_096),
      label: requiredText(params.label || id, 'Label', 200),
      title: current?.workspace === workspace ? current.title : null,
      token: params.token,
      waitsForInbox: params.provider === 'claude' && params.waitsForInbox === true,
      owner: connection,
      pending: new Map(),
      traffic: { since: now(), outgoing: 0, incoming: 0 },
    };
    if (session.token && (!isNativeId(session.token) || (delegates.has(session.token) && delegates.get(session.token) !== connection.session))) {
      throw new Error('Invalid or duplicate session credential');
    }
    if (current && current.workspace === workspace && current.token === session.token && current.waitsForInbox === session.waitsForInbox) {
      current.cwd = session.cwd;
      current.label = session.label;
      return publicSession(current);
    }
    disconnect(connection);
    connection.session = session;
    sessions.set(id, session);
    if (session.token) delegates.set(session.token, session);
    return publicSession(session);
  }

  function visibleMessage(session, id) {
    const record = messages.get(id);
    if (!record || record.message.workspace !== session.workspace ||
        (record.message.from !== session.id && !Object.hasOwn(record.deliveries, session.id))) {
      throw new Error('Message is unavailable in this session');
    }
    return record;
  }

  function publish(sender, recipients, text, original) {
    requiredText(text, 'Message', MAX_BODY);
    const time = now();
    const depth = original ? original.depth + 1 : 0;
    if (depth > MAX_REPLY_DEPTH) throw new Error('This reply chain has reached its limit. Use a direct message for a new topic.');
    for (const session of sessions.values()) expireInbox(session, time);
    const outgoing = traffic(sender, time);
    if (outgoing.outgoing + recipients.length > MAX_OUTGOING_PER_WINDOW) throw new Error('This session reached its send rate limit. Try again shortly.');
    for (const recipient of recipients) {
      if (recipient.pending.size >= MAX_PENDING) throw new Error(`Session ${recipient.id} has a full inbox. Try again after it catches up.`);
      if (traffic(recipient, time).incoming >= MAX_INCOMING_PER_WINDOW) throw new Error(`Session ${recipient.id} reached its receive rate limit. Try again shortly.`);
    }
    const message = {
      id: randomUUID(),
      from: sender.id,
      workspace: sender.workspace,
      cwd: sender.cwd,
      text,
      sentAt: new Date().toISOString(),
    };
    if (original) message.replyTo = original.message.id;
    const deliveries = Object.fromEntries(recipients.map(({ id }) => [id, { state: 'pending' }]));
    const bytes = Buffer.byteLength(JSON.stringify(message));
    reserveHistory(bytes);
    const record = { message, deliveries, bytes, depth, pendingCount: recipients.length, expiresAt: time + INBOX_TTL_MS };
    messages.set(message.id, record);
    historyBytes += bytes;
    outgoing.outgoing += recipients.length;
    for (const recipient of recipients) {
      traffic(recipient, time).incoming += 1;
      recipient.pending.set(message.id, record);
      if (recipient.waitsForInbox) continue;
      recipient.owner.peer.request('deliver', { ...message, to: recipient.id }).then((result) => {
        finishDelivery(recipient, message.id, result?.state === 'accepted'
          ? { state: 'accepted' }
          : { state: 'unknown', detail: typeof result?.detail === 'string' ? result.detail.slice(0, 256) : 'No delivery receipt' });
      }, (error) => {
        finishDelivery(recipient, message.id, {
          state: error instanceof RemoteError ? 'failed' : 'unknown',
          detail: error.message.slice(0, 256),
        });
      });
    }
    return { messageId: message.id, recipients: recipients.map(publicSession) };
  }

  function receive(sender, connection) {
    if (!sender.waitsForInbox) throw new Error('This session does not use a wake hook');
    if (sender.receiver && sender.receiver !== connection) return { listening: false };
    sender.receiver = connection;
    expireInbox(sender, now());
    const next = sender.pending.values().next().value;
    if (next) {
      const { message } = next;
      finishDelivery(sender, message.id, { state: 'accepted' });
      return { listening: true, message: { ...message, to: sender.id } };
    }
    return { listening: true };
  }

  function findRecipient(sender, id) {
    const recipient = sessions.get(id);
    if (!recipient || recipient.workspace !== sender.workspace) {
      throw new Error('Recipient is unavailable in this workspace');
    }
    if (recipient.id === sender.id) throw new Error('Choose another session as the recipient');
    return recipient;
  }

  function handle(connection, method, params) {
    if (method === 'register') return register(connection, params);
    if (method === 'health') {
      const session = sessions.get(params.sessionId);
      const description = session && {
        ...publicSession(session),
        transport: session.waitsForInbox ? 'claude-hook' : session.id.startsWith('codex:') ? 'codex-queue' : 'claude-inbox',
      };
      return { version: manifest.version, protocol: 1, pid: process.pid, session: description ?? null };
    }
    if (method === 'delegate') {
      if (connection.session) throw new Error('This connection already belongs to a session');
      const session = delegates.get(params.token);
      if (!session) throw new Error('The session is unavailable');
      connection.session = session;
      return publicSession(session);
    }
    const sender = connection.session;
    if (sender && sessions.get(sender.id) !== sender) throw new Error('This connection’s session has closed');
    if (method === 'list') {
      const workspace = sender?.workspace ?? requiredText(params.workspace, 'Workspace', 1_024);
      return listWorkspace(workspace);
    }
    if (!sender) throw new Error('Connect a live session before messaging');
    switch (method) {
      case 'list_sessions':
        return { session: publicSession(sender), sessions: listWorkspace(sender.workspace) };
      case 'set_title': {
        sender.title = params.title === null ? null : requiredText(params.title, 'Session title', MAX_SESSION_TITLE_LENGTH).trim();
        return publicSession(sender);
      }
      case 'receive':
        return receive(sender, connection);
      case 'broadcast': {
        const recipients = [...sessions.values()].filter((session) => session.workspace === sender.workspace && session.id !== sender.id);
        if (!recipients.length) throw new Error('There are no other connected sessions in this workspace');
        return publish(sender, recipients, params.text);
      }
      case 'send':
        return publish(sender, [findRecipient(sender, params.sessionId)], params.text);
      case 'reply': {
        const original = visibleMessage(sender, params.messageId);
        return publish(sender, [findRecipient(sender, original.message.from)], params.text, original);
      }
      case 'status': {
        const record = visibleMessage(sender, params.messageId);
        for (const id of Object.keys(record.deliveries)) {
          const recipient = sessions.get(id);
          if (recipient) expireInbox(recipient, now());
        }
        const deliveries = record.message.from === sender.id ? record.deliveries : { [sender.id]: record.deliveries[sender.id] };
        const replies = [...messages.values()].filter(({ message }) => message.replyTo === record.message.id &&
          (message.from === sender.id || sender.id === record.message.from)).map(({ message }) => message);
        return { message: record.message, deliveries, replies };
      }
      default:
        throw new Error('Unknown bridge operation');
    }
  }

  return { handle, disconnect };
}

export async function startBroker(socketPath, { now = () => performance.now() } = {}) {
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
  const directory = createDirectory(now);
  const sockets = new Set();
  const server = createServer((socket) => {
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    const connection = {};
    sockets.add(socket);
    connection.peer = openPeer(socket, (method, params) => directory.handle(connection, method, params), () => {
      sockets.delete(socket);
      directory.disconnect(connection);
    });
  });
  const removeSocketFile = await listenPrivateSocket(server, socketPath);
  return {
    close() {
      removeSocketFile();
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
