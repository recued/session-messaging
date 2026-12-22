import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { claudeHome } from './claude.mjs';
import { codexHome } from './codex.mjs';
import { displayPath } from './projects.mjs';

// Both clients run SessionStart hooks when a conversation resumes or after they compact it. Claude
// uses the tool ListAgents to see the other Claude Code sessions.
const clients = {
  claude: {
    name: 'Claude Code', home: claudeHome, file: 'settings.json', events: { SessionStart: 'resume|compact', PostToolUse: 'ListAgents' },
    installed: 'Open sessions use it without a restart.',
  },
  codex: {
    name: 'Codex', home: codexHome, file: 'hooks.json', events: { SessionStart: 'resume|compact' },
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

// Lists where a settings file has our hook. Version 0.3 used only the first event.
function ownHooks(settings, events) {
  return Object.keys(events).flatMap((event) => (settings.hooks?.[event] ?? []).flatMap(({ matcher, hooks }) => (
    (hooks ?? []).filter(isOurs).map(({ command }) => ({ event, matcher, command }))
  )));
}

const covers = (own, events) => Object.entries(events).every(([event, matcher]) => own.some((hook) => hook.event === event && hook.matcher === matcher));

function withoutOurs(groups = []) {
  return groups.flatMap((group) => {
    if (!group.hooks?.some(isOurs)) return [group];
    const hooks = group.hooks.filter((hook) => !isOurs(hook));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
}

export function changeHooks(action, entry) {
  // Read both files first, so a problem in one leaves the other unchanged too.
  const targets = Object.values(clients).map((client) => ({ ...client, path: join(client.home(), client.file) }))
    .map((client) => ({ ...client, settings: readSettings(client.path) }));
  const command = hookCommand(entry);
  return targets.map(({ name, home, path, settings, events, installed }) => {
    if (!existsSync(home())) return `${name}: skipped, because ${displayPath(home())} does not exist.`;
    const own = ownHooks(settings, events);
    if (action === 'remove' && !own.length) return `${name}: the hook was not installed.`;
    if (action === 'install' && covers(own, events) && own.every((hook) => hook.command === command)) {
      return `${name}: already installed in ${displayPath(path)}.`;
    }
    const { hooks: previous, ...rest } = settings;
    const hooks = { ...previous };
    for (const [event, matcher] of Object.entries(events)) {
      hooks[event] = withoutOurs(hooks[event]);
      if (action === 'install') hooks[event].push({ matcher, hooks: [{ type: 'command', command, timeout: 10 }] });
      if (!hooks[event].length) delete hooks[event];
    }
    writeSettings(path, Object.keys(hooks).length ? { ...settings, hooks } : rest);
    return action === 'install' ? `${name}: installed in ${displayPath(path)}. ${installed}` : `${name}: removed from ${displayPath(path)}.`;
  });
}

export function hookStatus(client) {
  const { home, file, events } = clients[client];
  let own;
  try {
    own = ownHooks(readSettings(join(home(), file)), events);
  } catch (error) {
    return error.message;
  }
  if (!own.length) return 'not installed';
  const missing = own.flatMap(({ command }) => [...command.matchAll(/'([^']+)'/g)]).map(([, path]) => path).find((path) => !existsSync(path));
  if (missing) return `broken: ${missing} does not exist. Run hooks install again.`;
  return covers(own, events) ? 'installed' : 'installed by an older version. Run hooks install again.';
}

// Codex runs a hook only after its user has reviewed it, and asks again when the hook has changed.
export async function codexHookTrust(connection) {
  const { data } = await connection.request('hooks/list', { cwds: [process.cwd()] });
  return data.flatMap(({ hooks }) => hooks).find(isOurs)?.trustStatus;
}
