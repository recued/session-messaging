import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeSessions } from './claude.mjs';
import { codexSessions } from './codex.mjs';
import { cut, shortId } from './message.mjs';
import { projectFinder, settingsHome } from './projects.mjs';

const MAX_TITLE_LENGTH = 120;
const titleFile = (id) => join(settingsHome(), 'titles', id);
const oneLine = (text) => text?.replace(/[\s\p{Cc}]+/gu, ' ').trim() || undefined;

function readTitle(id) {
  try {
    return readFileSync(titleFile(id), 'utf8');
  } catch {
    return undefined;
  }
}

export function setTitle(id, text) {
  const full = oneLine(text);
  const title = cut(full, MAX_TITLE_LENGTH);
  mkdirSync(join(settingsHome(), 'titles'), { recursive: true, mode: 0o700 });
  writeFileSync(titleFile(id), title, { mode: 0o600 });
  return title === full ? title : `${title} (cut to ${MAX_TITLE_LENGTH} characters)`;
}

export function clearTitle(id) {
  rmSync(titleFile(id), { force: true });
}

export function currentSession(provider) {
  if (provider !== undefined && !['codex', 'claude'].includes(provider)) throw new Error('--provider expects codex or claude');
  const ids = { codex: process.env.CODEX_THREAD_ID, claude: process.env.CLAUDE_CODE_SESSION_ID };
  if (!provider && ids.codex && ids.claude) {
    throw new Error('This shell has the environment of both clients. Pass --provider codex or --provider claude.');
  }
  const client = provider ?? Object.keys(ids).find((name) => ids[name]);
  if (!client) return undefined;
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ids[client] ?? '')) {
    throw new Error(`This shell has no ${client === 'codex' ? 'CODEX_THREAD_ID' : 'CLAUDE_CODE_SESSION_ID'}. Run the command from the shell tool of an open session.`);
  }
  return { client, clientName: client === 'codex' ? 'Codex' : 'Claude Code', id: ids[client].toLowerCase() };
}

// Both clients publish their open sessions, so nothing has to register or keep running.
export async function openRoster({ self, codexSocket }) {
  // This reads config.json and can fail, so it comes before the connection that would have to be closed.
  const locate = projectFinder();
  const [claude, codex] = await Promise.all([claudeSessions(), codexSessions(codexSocket)]);
  const describe = async (session) => ({
    // A Codex thread without a name shows its first prompt, which can be long.
    ...session, title: readTitle(session.id) ?? cut(oneLine(session.name), MAX_TITLE_LENGTH), ...await locate(session.cwd),
  });
  const sessions = await Promise.all([...claude.sessions, ...codex.sessions].map(describe));
  let me = self && sessions.find(({ id }) => id === self.id);
  if (self && !me) me = { ...await describe({ ...self, cwd: process.cwd() }), unlisted: true };
  const { project } = me ?? await locate(process.cwd());
  return {
    me, project, sessions, codexSocket, codex: codex.connection,
    notes: [...claude.notes, ...codex.notes], hint: codex.hint, close: () => codex.connection?.close(),
  };
}

export function matchSession(sessions, query) {
  const id = query.toLowerCase().replace(/^(codex|claude):/, '');
  if (!/^[0-9a-f-]{8,36}$/.test(id)) throw new Error(`${query} is not a session ID. Run sessions to see them.`);
  const matches = sessions.filter((session) => session.id.endsWith(id) || session.id.startsWith(id));
  if (matches.length > 1) throw new Error(`${query} matches ${matches.length} sessions. Use the full ID: ${matches.map((match) => match.id).join(' or ')}.`);
  return { id, session: matches[0] };
}

export const describeSession = ({ clientName, id, title }) => `${clientName} ${shortId(id)}${title ? ` "${cut(title, 60)}"` : ''}`;
