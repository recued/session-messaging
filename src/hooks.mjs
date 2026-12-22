import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeHome } from './claude.mjs';
import { codexHome } from './codex.mjs';
import { displayPath } from './projects.mjs';

const clients = {
  claude: {
    name: 'Claude Code', home: claudeHome, file: 'settings.json',
    installed: 'Open sessions use it from their next compaction.',
  },
  codex: {
    name: 'Codex', home: codexHome, file: 'hooks.json',
    installed: 'Codex asks you to review it when it starts next. Trust it there, then reopen your sessions.',
  },
};
const isOurs = ({ command }) => command?.endsWith("/cli.mjs' hooks run") ?? false;
const shellQuote = (path) => `'${path.replaceAll("'", "'\\''")}'`;

function hookCommand(entry) {
  // Homebrew deletes the folder of the exact version on upgrade, and keeps this link to the current one.
  const link = process.execPath.replace(/\/Cellar\/([^/]+)\/[^/]+\//, '/opt/$1/');
  const node = existsSync(link) ? link : process.execPath;
  // npm runs nothing when it uninstalls a package, so the hook has to end quietly once the package is gone.
  return `[ ! -f ${shellQuote(entry)} ] || ${shellQuote(node)} ${shellQuote(entry)} hooks run`;
}

function readSettings(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${displayPath(path)} is not valid JSON: ${error.message}`);
  }
}

function writeSettings(path, settings) {
  // Follow a link to a dotfiles folder, and replace the file in one step.
  const target = existsSync(path) ? realpathSync(path) : path;
  const temporary = `${target}.session-messaging-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: existsSync(target) ? statSync(target).mode & 0o777 : 0o600 });
  renameSync(temporary, target);
}

function withoutHook(settings) {
  const groups = (settings.hooks?.SessionStart ?? []).flatMap((group) => {
    if (!group.hooks?.some(isOurs)) return [group];
    const hooks = group.hooks.filter((hook) => !isOurs(hook));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
  const { SessionStart, ...events } = settings.hooks ?? {};
  const hooks = groups.length ? { ...settings.hooks, SessionStart: groups } : events;
  const { hooks: previous, ...rest } = settings;
  return Object.keys(hooks).length ? { ...settings, hooks } : rest;
}

const installedCommand = (settings) => settings.hooks?.SessionStart?.flatMap(({ hooks }) => hooks ?? []).find(isOurs)?.command;

// Both clients run SessionStart hooks when a conversation resumes or after they compact it, and
// add what the hook prints to the conversation.
export function changeHooks(action, entry) {
  // Read both files first, so a problem in one leaves the other unchanged too.
  const targets = Object.values(clients).map((client) => ({ ...client, path: join(client.home(), client.file) }))
    .map((client) => ({ ...client, settings: readSettings(client.path) }));
  return targets.map(({ name, home, path, settings, installed }) => {
    if (!existsSync(home())) return `${name}: skipped, because ${displayPath(home())} does not exist.`;
    const current = installedCommand(settings);
    if (action === 'remove') {
      if (!current) return `${name}: the hook was not installed.`;
      writeSettings(path, withoutHook(settings));
      return `${name}: removed from ${displayPath(path)}.`;
    }
    const command = hookCommand(entry);
    if (current === command) return `${name}: already installed in ${displayPath(path)}.`;
    const base = withoutHook(settings);
    const group = { matcher: 'resume|compact', hooks: [{ type: 'command', command, timeout: 10 }] };
    writeSettings(path, { ...base, hooks: { ...base.hooks, SessionStart: [...(base.hooks?.SessionStart ?? []), group] } });
    return `${name}: installed in ${displayPath(path)}. ${installed}`;
  });
}

export function hookStatus(client) {
  const { home, file } = clients[client];
  let command;
  try {
    command = installedCommand(readSettings(join(home(), file)));
  } catch (error) {
    return error.message;
  }
  if (!command) return 'not installed';
  const missing = [...command.matchAll(/'([^']+)'/g)].map(([, path]) => path).find((path) => !existsSync(path));
  return missing ? `broken: ${missing} does not exist. Run hooks install again.` : 'installed';
}

// Codex runs a hook only after its user has reviewed it.
export async function codexHookTrust(connection) {
  const { data } = await connection.request('hooks/list', { cwds: [process.cwd()] });
  return data.flatMap(({ hooks }) => hooks).find(isOurs)?.trustStatus;
}
