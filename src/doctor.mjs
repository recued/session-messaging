import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { codexHookTrust, hookStatus } from './hooks.mjs';
import { version } from './manifest.mjs';
import { currentSession, openRoster } from './roster.mjs';

const run = promisify(execFile);
// In an open session, /hooks can still show the hook from before the change. The question at the start is about the current one.
const NEEDS_REVIEW = {
  untrusted: 'installed, but Codex waits for you to review it. Start codex in another terminal, and it asks you.',
  modified: 'installed, but it has changed since you approved it. Start codex in another terminal, and it asks you again.',
};

async function installedVersion(binary) {
  try {
    return (await run(binary, ['--version'], { timeout: 5_000 })).stdout.trim();
  } catch (error) {
    return error.code === 'ENOENT' ? 'not installed' : 'could not be read';
  }
}

function sessionReport(self, { me, hint }, issue) {
  if (issue) return { status: 'unavailable', detail: issue };
  if (!self) return { status: 'outside_session' };
  const { client, id } = self;
  if (me.unlisted) return { status: 'unlisted', client, id, detail: [`${me.clientName} does not list this session, so other sessions cannot find it.`, client === 'codex' && hint].filter(Boolean).join(' ') };
  return { status: 'ready', client, id, title: me.title, project: me.project };
}

export async function diagnose({ provider, codexSocket }) {
  let self;
  let issue;
  try {
    self = currentSession(provider);
  } catch (error) {
    issue = error.message;
  }
  const [roster, codex, claude] = await Promise.all([
    openRoster({ self, codexSocket }), installedVersion('codex'), installedVersion('claude'),
  ]);
  let codexHook = hookStatus('codex');
  if (codexHook === 'installed' && roster.codex) {
    const trust = await codexHookTrust(roster.codex).catch(() => undefined);
    codexHook = NEEDS_REVIEW[trust] ?? codexHook;
  }
  roster.close();
  const session = sessionReport(self, roster, issue);
  const open = (client) => roster.sessions.filter((entry) => entry.client === client && !entry.scripted).length;
  return {
    ok: ['ready', 'outside_session'].includes(session.status) && !roster.notes.length,
    version,
    node: process.version,
    platform: process.platform,
    session,
    clients: {
      codex: { version: codex, openSessions: open('codex'), daemon: roster.codex ? 'running' : roster.hint && 'not running', hook: codexHook },
      claude: { version: claude, openSessions: open('claude'), hook: hookStatus('claude') },
    },
    notes: roster.notes,
  };
}
