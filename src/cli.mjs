#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { defaultSocket, isNativeId, startBroker } from './broker.mjs';
import { bindPrefix, connectPeer } from './ipc.mjs';

const entry = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const shellOperations = {
  send: 'send', broadcast: 'broadcast', reply: 'reply',
  title: 'set_title', status: 'status', leave: 'leave',
};
const workspaceOption = { workspace: { type: 'string' } };
const providerOption = { provider: { type: 'string' } };
const launchOptions = { ...workspaceOption, label: { type: 'string' }, resume: { type: 'string' } };
const help = `Usage
  session-messaging serve [--socket PATH]
  session-messaging doctor [--workspace NAME] [--provider codex|claude] [--codex-socket PATH] [--socket PATH]
  session-messaging join [--workspace NAME] [--label NAME] [--provider codex|claude] [--codex-socket PATH]
  session-messaging sessions [--workspace NAME] [--socket PATH]
  session-messaging send SESSION_ID TEXT
  session-messaging broadcast TEXT
  session-messaging reply MESSAGE_ID TEXT
  session-messaging title TEXT | title --clear
  session-messaging status MESSAGE_ID
  session-messaging leave
  session-messaging codex [--workspace NAME] [--label NAME] [--resume UUID] [-- NATIVE_ARGS]
  session-messaging claude [--workspace NAME] [--label NAME] [--resume UUID] [-- NATIVE_ARGS]

Open the coding clients from their normal working directories. A Git repository
and its linked worktrees share a default workspace. Set --workspace to override it.
Run join and the shell messaging commands from Bash inside the open session.
On success, join prints the session address and exits. The receiver stays connected.
Pass --provider to select the current client if both environments are present.
Set SESSION_MESSAGING_SOCKET or pass --socket to select a different local bridge.
`;

function defaultWorkspace() {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2_000,
    }).trim();
    return realpathSync(gitDir);
  } catch {
    return realpathSync(process.cwd());
  }
}

function shellParams(command, args, clear) {
  if (clear && (command !== 'title' || args.length)) throw new Error('Use title --clear on its own');
  const [first, ...rest] = args;
  switch (command) {
    case 'send':
      if (!first || !rest.length) throw new Error('Use send SESSION_ID TEXT');
      return { sessionId: first, text: rest.join(' ') };
    case 'reply':
      if (!first || !rest.length) throw new Error('Use reply MESSAGE_ID TEXT');
      return { messageId: first, text: rest.join(' ') };
    case 'broadcast':
      if (!first) throw new Error('Use broadcast TEXT');
      return { text: args.join(' ') };
    case 'title':
      if (!first && !clear) throw new Error('Use title TEXT or title --clear');
      return { title: clear ? null : args.join(' ') };
    case 'status':
      if (args.length !== 1) throw new Error('Use status MESSAGE_ID');
      return { messageId: first };
    case 'leave':
      if (args.length) throw new Error('Use leave without a session ID');
      return {};
  }
}

// An agent may have started the broker already, for example after a computer restart. Every
// session can use that broker, so serve reports it and succeeds.
async function runningBroker(socketPath) {
  const { brokerHealth } = await import('./doctor.mjs');
  const { status, version, pid, detail } = await brokerHealth(socketPath);
  const stop = pid ? `run kill ${pid}` : `kill the process shown by lsof -U | grep '${bindPrefix(socketPath)}'`;
  if (status !== 'ready' && status !== 'legacy') {
    throw new Error(`The broker at ${socketPath} is not usable (${detail ?? status}). To replace it, ${stop}, then run serve again.`);
  }
  const facts = [version && `version ${version}`, pid && `process ${pid}`].filter(Boolean).join(', ');
  return `Session messaging is already running at ${socketPath}${facts && ` (${facts})`}. Sessions can join it now.\n` +
    `To replace it, ${stop}, then run serve again. Joined sessions must join again afterwards.\n`;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(args) {
  const [command, ...tail] = args;
  if (!command || ['help', '--help', '-h'].includes(command)) {
    process.stdout.write(help);
    return;
  }
  if (command === '_mcp-codex') {
    const { serveCodexTools } = await import('./mcp.mjs');
    await serveCodexTools(...tail);
    return;
  }
  if (command === '_join-worker') {
    const { runJoinWorker } = await import('./join.mjs');
    runJoinWorker();
    return;
  }
  if (command === '_mcp-claude' || command === '_claude-session-start' || command === '_claude-wait') {
    const claude = await import('./claude.mjs');
    const action = {
      '_mcp-claude': claude.serveClaudeTools,
      '_claude-session-start': claude.updateClaudeBinding,
      '_claude-wait': claude.waitForClaudeMessage,
    }[command];
    await action();
    return;
  }
  const launcher = command === 'codex' || command === 'claude';
  const method = Object.hasOwn(shellOperations, command) ? shellOperations[command] : undefined;
  const split = launcher ? tail.indexOf('--') : -1;
  const cliArgs = split === -1 ? tail : tail.slice(0, split);
  const nativeArgs = split === -1 ? [] : tail.slice(split + 1);
  const options = {
    socket: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  };
  if (launcher) Object.assign(options, launchOptions);
  if (command === 'join') Object.assign(options, workspaceOption, providerOption, {
    label: { type: 'string' }, 'codex-socket': { type: 'string' },
  });
  if (command === 'sessions' || command === 'doctor') Object.assign(options, workspaceOption, providerOption);
  if (command === 'doctor') options['codex-socket'] = { type: 'string' };
  if (method) Object.assign(options, providerOption);
  if (command === 'title') options.clear = { type: 'boolean' };
  const { values, positionals } = parseArgs({ args: cliArgs, allowPositionals: Boolean(method), options });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  const socketPath = resolve(values.socket ?? process.env.SESSION_MESSAGING_SOCKET ?? defaultSocket);
  if (command === 'serve') {
    let broker;
    try {
      broker = await startBroker(socketPath);
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      process.stdout.write(await runningBroker(socketPath));
      return;
    }
    const stop = async () => { await broker.close(); };
    // SIGHUP arrives when the terminal closes or the user logs out.
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
    process.stdout.write(`Session messaging is listening at ${socketPath}\n`);
    return;
  }
  if (method) {
    const { joinedCommand } = await import('./join.mjs');
    print(await joinedCommand(socketPath, values.provider, method, shellParams(command, positionals, values.clear)));
    return;
  }
  if (command === 'sessions' && values.workspace === undefined) {
    const { joinedCommand } = await import('./join.mjs');
    const roster = await joinedCommand(socketPath, values.provider, 'list_sessions', {}, true);
    if (roster) {
      print(roster.sessions);
      return;
    }
  }
  const workspace = values.workspace ?? defaultWorkspace();
  if (!workspace.trim()) throw new Error('Enter a workspace name');
  if (command === 'doctor') {
    const { diagnose } = await import('./doctor.mjs');
    const result = await diagnose({
      socketPath, workspace, provider: values.provider,
      codexSocket: values['codex-socket'] && resolve(values['codex-socket']),
    });
    print(result);
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (command === 'join') {
    const { joinSession } = await import('./join.mjs');
    print(await joinSession({
      entry, socketPath, workspace, explicitWorkspace: values.workspace !== undefined, label: values.label,
      provider: values.provider, codexSocket: values['codex-socket'] && resolve(values['codex-socket']),
    }));
    return;
  }
  if (command === 'sessions') {
    const peer = await connectPeer(socketPath);
    try {
      print(await peer.request('list', { workspace }));
    } finally {
      peer.close();
    }
    return;
  }
  if (values.resume && !isNativeId(values.resume)) throw new Error('--resume expects a native session UUID');
  const launch = { socketPath, workspace, entry, root, label: values.label, resume: values.resume, args: nativeArgs };
  if (command === 'codex') {
    const { runCodex } = await import('./codex.mjs');
    process.exitCode = await runCodex(launch);
  } else if (command === 'claude') {
    const { runClaude } = await import('./claude.mjs');
    process.exitCode = await runClaude(launch);
  } else {
    throw new Error(`Unknown command ${command}. Run session-messaging --help.`);
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`Session messaging: ${error.message}\n`);
  process.exitCode = 1;
});
