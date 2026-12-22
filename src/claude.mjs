import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { homedir, uptime } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { matchingLines } from './log.mjs';
import { addressedTo } from './message.mjs';

// Earlier versions have no inbox, or only have one if a server-side setting turned it on.
const CLAUDE_MINIMUM = '2.1.248';
const INBOX_TIMEOUT_MS = 3_000;
const RECEIPT_TIMEOUT_MS = 2_000;

export const claudeHome = () => resolve(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'));

const isBlocked = ({ code }) => code === 'EPERM' || code === 'EACCES';

function isSocket(path) {
  return lstatSync(path, { throwIfNoEntry: false })?.isSocket() ?? false;
}

// The sandboxes on Linux hide the processes outside them, so a process that seems to be gone can
// still run. Its inbox then gives the answer: nobody accepts connections once the session has ended.
async function isOpen({ pid, messagingSocketPath: inbox }) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (isBlocked(error)) return true;
  }
  if (!inbox || !isSocket(inbox)) return false;
  const socket = createConnection(inbox);
  return new Promise((resolve) => {
    socket.once('connect', () => resolve(true));
    socket.once('error', (error) => resolve(isBlocked(error)));
  }).finally(() => socket.destroy());
}

function startupTime() {
  try {
    return Date.now() - uptime() * 1_000;
  } catch {
    return 0; // The Codex sandbox does not allow this call.
  }
}

// Claude Code keeps one record per running process. An abrupt end, such as a power loss, leaves
// the record behind, and after the restart its process ID can belong to something else.
export async function claudeSessions() {
  const directory = join(claudeHome(), 'sessions');
  const startedUp = startupTime();
  const sessions = new Map();
  const notes = [];
  for (const name of existsSync(directory) ? readdirSync(directory) : []) {
    if (!/^\d+\.json$/.test(name)) continue;
    const file = join(directory, name);
    let record;
    try {
      record = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      notes.push(`Claude Code session record ${name} could not be read.`);
      continue;
    }
    if (record.startedAt < startedUp || !await isOpen(record)) continue;
    const scripted = record.entrypoint?.startsWith('sdk-') ?? false;
    const missing = ['sessionId', 'cwd', 'messagingSocketPath'].filter((field) => typeof record[field] !== 'string');
    if (missing.length) {
      const reason = missing[0] === 'messagingSocketPath'
        ? `it has no inbox. Messages need Claude Code ${CLAUDE_MINIMUM} or newer, and /status in that session shows its peer address`
        : `its record has no ${missing.join(', ')}`;
      if (!scripted) notes.push(`A Claude Code session (process ${record.pid}, version ${record.version}) is not listed: ${reason}.`);
      continue;
    }
    const id = record.sessionId.toLowerCase();
    if (!isSocket(record.messagingSocketPath) || sessions.get(id)?.updatedAt > record.updatedAt) continue;
    sessions.set(id, {
      client: 'claude', clientName: 'Claude Code', id, cwd: record.cwd, name: record.name,
      // The other states are "idle" and "shell", a finished turn with a background command.
      busy: record.status === 'busy' || record.status === 'waiting',
      scripted, updatedAt: record.updatedAt, inbox: record.messagingSocketPath, file,
    });
  }
  return { sessions: [...sessions.values()], notes };
}

// Finds a conversation log by its session ID or by the end of it.
export function claudeLog(id) {
  const projects = join(claudeHome(), 'projects');
  const logs = (existsSync(projects) ? readdirSync(projects, { withFileTypes: true }) : [])
    .filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => readdirSync(join(projects, name)).filter((file) => file.endsWith(`${id}.jsonl`)).map((file) => join(projects, name, file)));
  return logs.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

// Finds the logs of a session and of its subagents, whose work belongs to it.
export function claudeLogs(id) {
  const log = claudeLog(id);
  if (!log) return [];
  const folder = log.replace(/\.jsonl$/, '/subagents');
  const subagents = existsSync(folder) ? readdirSync(folder, { recursive: true }).filter((file) => file.endsWith('.jsonl')) : [];
  return [log, ...subagents.map((file) => join(folder, file))];
}

// Returns what an entry of a log says and does. A shell command can also change a file, and only the
// editing tools say that they do.
export function claudeWork({ type, message, isMeta }) {
  if (isMeta || !['assistant', 'user'].includes(type)) return [];
  if (typeof message?.content === 'string') return [{ sign: 'mentioned', text: message.content }];
  return (message?.content ?? []).flatMap(({ type: part, text, name, input = {} }) => {
    if (part === 'text') return [{ sign: 'mentioned', text }];
    // A message to another session about a file is not work on it.
    if (part !== 'tool_use' || name === 'SendMessage') return [];
    const path = input.file_path ?? input.notebook_path;
    return [{ sign: !path ? 'used' : name === 'Read' ? 'read' : 'edited', path, text: typeof input.command === 'string' ? input.command : JSON.stringify(input) }];
  });
}

function writeToInbox({ inbox, file, id }, content) {
  // The body of an inbox message is not documented. This is the form Claude Code accepts.
  const frame = { type: 'user', message: { role: 'user', content } };
  const socket = createConnection(inbox);
  return new Promise((resolve, reject) => {
    socket.setTimeout(INBOX_TIMEOUT_MS, () => reject(new Error('its inbox did not respond')));
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('its inbox closed the connection')));
    socket.once('connect', () => {
      try {
        // A Claude Code process can switch to another conversation and keep its inbox.
        if (JSON.parse(readFileSync(file, 'utf8')).sessionId.toLowerCase() !== id) throw new Error('it has moved to another conversation');
        socket.end(`${JSON.stringify(frame)}\n`);
      } catch (error) {
        reject(error);
      }
    });
    socket.once('finish', resolve);
  }).finally(() => socket.destroy());
}

// Claude Code does not answer on the inbox. Its log shows the whole message once the conversation
// has it, and only a preview while the message waits for the user's approval.
export function claudeReceipt(log, session, messageId, from = 0) {
  const lines = [...matchingLines(log, [messageId], from)];
  if (lines.some((line) => line.includes(addressedTo(session)))) return 'delivered';
  return lines.length ? 'held' : undefined;
}

export async function sendToClaude(session, messageId, content) {
  let log = claudeLog(session.id);
  const from = log ? statSync(log).size : 0;
  await writeToInbox(session, content);
  for (const until = Date.now() + RECEIPT_TIMEOUT_MS; Date.now() < until;) {
    await delay(100);
    log ??= claudeLog(session.id);
    const receipt = log && claudeReceipt(log, session.id, messageId, from);
    if (receipt) return receipt;
  }
  return 'unconfirmed';
}
