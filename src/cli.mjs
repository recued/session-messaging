#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { claudeLog, sendToClaude } from './claude.mjs';
import { codexLog, sendToCodex } from './codex.mjs';
import { matchingLines, strings } from './log.mjs';
import {
  addressedTo, composeMessage, MAX_REPLIES, MAX_TEXT_LENGTH, newMessageId, parseMessageId, quoteOf, receivedMessages, shortId,
} from './message.mjs';
import { displayPath } from './projects.mjs';
import { clearTitle, currentSession, describeSession, matchSession, openRoster, setTitle } from './roster.mjs';

const entry = fileURLToPath(import.meta.url);
const help = `Usage
  session-messaging sessions [--all] [--json]
  session-messaging send SESSION TEXT
  session-messaging broadcast TEXT [--wake]
  session-messaging reply MESSAGE_ID TEXT
  session-messaging status MESSAGE_ID
  session-messaging title TEXT | title --clear
  session-messaging doctor

Run these from the shell tool of an open Codex or Claude Code session. Every open session can
receive messages. There is nothing to start and nothing to join.

sessions   Lists the open sessions in this project. --all adds the other projects.
send       SESSION is an ID from the list. A closed Codex thread also works.
broadcast  Reaches the busy sessions in this project. --wake adds the idle ones.
status     Shows whether each recipient has the message, and the replies to it.

--provider codex|claude  Choose the client if the shell has the environment of both.
--codex-socket PATH      Use a local Codex App Server other than the daemon.
`;

const nothingToDo = 'Every open Codex and Claude Code session can receive messages. Run sessions to see them.';
const retiredCommands = {
  serve: `There is no broker to start any more. ${nothingToDo}`,
  join: `There is nothing to join any more. ${nothingToDo}`,
  leave: `There is nothing to leave any more. ${nothingToDo}`,
};
const details = {
  held: 'waiting for the user to approve it in that session',
  unconfirmed: 'written to its inbox, but its log does not show the message yet',
};

const print = (text) => process.stdout.write(`${text}\n`);
const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;
const quoted = (path) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

function messageText(words, usage) {
  const text = words.join(' ').trim();
  if (!text) throw new Error(`Use ${usage}`);
  if (text.length > MAX_TEXT_LENGTH) {
    throw new Error(`The message has ${text.length} characters and the limit is ${MAX_TEXT_LENGTH}. Write the details to a file and send its path.`);
  }
  return text;
}

function ownLog({ client, id }) {
  const log = client === 'claude' ? claudeLog(id) : codexLog(id)?.path;
  return log?.endsWith('.jsonl') ? log : undefined;
}

function reasonFor(error) {
  if (error.code === 'EPERM' || error.code === 'EACCES') return 'the sandbox of this shell blocked the connection. Run the command outside the sandbox';
  if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') return 'the session has closed';
  return error.message;
}

function findRecipient({ sessions, me, notes }, query) {
  const { id, session } = matchSession(sessions, query);
  if (session?.id === me.id) throw new Error(`${query} is this session.`);
  if (session) return session;
  const thread = codexLog(id);
  if (thread) return { client: 'codex', clientName: 'Codex', id: thread.id, closed: true };
  if (claudeLog(id)) throw new Error(`Claude Code session ${query} is closed, so it cannot receive messages. Open it with claude --resume, then send again.`);
  throw new Error([`No session matches ${query}. Run sessions --all to see the open ones.`, ...notes].join('\n'));
}

async function deliver({ me, codex, codexSocket }, recipients, { kind, text, depth, replyTo, quote, broadcast }) {
  const id = newMessageId(me.id, depth);
  const replyCommand = `${quoted(entry)} reply ${id} "TEXT"${codexSocket ? ` --codex-socket ${quoted(codexSocket)}` : ''}`;
  const results = await Promise.all(recipients.map(async (to) => {
    const content = composeMessage({
      kind, id, replyTo, from: me, to, audience: broadcast && recipients.length, quote, text, replyCommand,
    });
    try {
      const state = to.client === 'claude' ? await sendToClaude(to, id, content) : await sendToCodex(codex, to.id, content);
      return { to, state, detail: to.closed ? 'closed now, and reads it when it is opened again' : details[state] };
    } catch (error) {
      return { to, state: 'failed', detail: reasonFor(error) };
    }
  }));
  const lines = results.map(({ to, state, detail }) => `  ${state.padEnd(11)}  ${describeSession(to)}${detail ? ` (${detail})` : ''}`);
  if (results.every(({ state }) => state === 'failed')) throw new Error(`Not sent.\n${lines.join('\n')}`);
  print([`${kind} ${id}${replyTo ? ` to ${replyTo}` : ''}`, ...lines].join('\n'));
}

function listSessions({ me, project, sessions, notes }, { all, json }) {
  const visible = sessions.filter(({ id, scripted }) => !scripted || id === me?.id);
  const shown = visible.filter((session) => all || session.project === project);
  if (json) {
    print(JSON.stringify(shown.map(({ client, id, busy, title, cwd, folder, ...session }) => ({
      id, shortId: shortId(id), client, state: busy ? 'busy' : 'idle', title: title ?? null, project: session.project, folder, cwd, current: id === me?.id,
    })), null, 2));
    return;
  }
  if (!shown.length) print(`No open sessions in ${displayPath(project)}.`);
  for (const [path, members] of Map.groupBy(shown, (session) => session.project)) {
    const width = Math.max(...members.map(({ folder }) => folder.length));
    print(`${displayPath(path)}: ${count(members.length, 'open session')}`);
    for (const { id, clientName, busy, folder, title } of members) {
      print(`${shortId(id)}  ${clientName.padEnd(11)}  ${busy ? 'busy' : 'idle'}  ${folder.padEnd(width)}  ${title ?? '(no title)'}${id === me?.id ? ' (this session)' : ''}`);
    }
  }
  const others = visible.length - shown.length;
  if (others) print(`${count(others, 'open session')} in other projects. Add --all to list them.`);
  for (const note of notes) process.stderr.write(`${note}\n`);
}

async function broadcast(roster, { wake }, words) {
  const text = messageText(words, 'broadcast TEXT');
  const { me, sessions, notes } = roster;
  const peers = sessions.filter(({ id, project, scripted }) => id !== me.id && project === me.project && !scripted);
  const idle = peers.filter(({ busy }) => !busy);
  const recipients = wake ? peers : peers.filter(({ busy }) => busy);
  const skipped = wake || !idle.length ? [] : [
    `Skipped ${count(idle.length, 'idle session')}, because a message would wake them. Use send to reach one, or --wake to include them all.`,
    ...idle.map((session) => `  ${describeSession(session)}`),
  ];
  if (!recipients.length) throw new Error(['Not sent. No other session in this project is ' + (idle.length ? 'busy.' : 'open.'), ...skipped, ...notes].join('\n'));
  await deliver(roster, recipients, { kind: 'Message', text, broadcast: true });
  if (skipped.length) print(skipped.join('\n'));
}

async function reply(roster, options, [messageId, ...words]) {
  const text = messageText(words, 'reply MESSAGE_ID TEXT');
  const { sender, depth } = parseMessageId(messageId);
  if (depth >= MAX_REPLIES) throw new Error(`This exchange has reached ${MAX_REPLIES} replies. Use send for a new topic.`);
  const to = findRecipient(roster, sender);
  const log = ownLog(roster.me);
  const original = log && receivedMessages(log, roster.me.id).get(messageId);
  await deliver(roster, [to], { kind: 'Reply', text, depth: depth + 1, replyTo: messageId, quote: quoteOf(original) });
}

// The sender's own log has the list that send or broadcast printed. Each recipient's log shows
// whether the message has arrived since then.
function status({ me }, options, [messageId]) {
  parseMessageId(messageId ?? '');
  const log = ownLog(me);
  const pattern = new RegExp(`^(?:Question|Message|Reply) ${messageId}(?: to \\S+)?\\n((?:  \\w+ +(?:Codex|Claude Code) [0-9a-f]{8}.*\\n?)+)`, 'm');
  const list = (log ? matchingLines(log, [messageId]) : [])
    .flatMap((line) => [...strings(JSON.parse(line))]).map((text) => pattern.exec(text.replaceAll('\\n', '\n'))?.[1]).find(Boolean);
  if (!list) throw new Error(`This session has no record of sending ${messageId}.`);
  for (const [, state, name, id] of list.matchAll(/^  (\w+) +(Codex|Claude Code) ([0-9a-f]{8})/gm)) {
    const target = name === 'Codex' ? codexLog(id)?.path : claudeLog(id);
    const lines = target?.endsWith('.jsonl') ? matchingLines(target, [messageId]) : [];
    const arrived = lines.some((line) => line.includes(addressedTo(id)));
    const now = arrived ? 'delivered' : state === 'unconfirmed' && lines.length ? 'held' : state;
    print(`  ${now.padEnd(11)}  ${name} ${id}${details[now] ? ` (${now === 'held' ? `${details.held}, or declined there` : details[now]})` : ''}`);
  }
  for (const { id, kind, from, replyTo, text } of receivedMessages(log, me.id).values()) {
    if (replyTo === messageId) print(`${kind} ${id} from ${from}:\n${text}`);
  }
}

function title(self, { clear }, words) {
  if (clear) {
    clearTitle(self.id);
    print('Title cleared.');
    return;
  }
  const text = words.join(' ').trim();
  if (!text) throw new Error('Use title TEXT or title --clear');
  const saved = setTitle(self.id, text);
  print(`Title set: ${saved}${saved.endsWith('…') ? ' (cut to 120 characters)' : ''}`);
}

const commands = {
  sessions: { run: listSessions, options: { all: { type: 'boolean' }, json: { type: 'boolean' } }, anywhere: true },
  send: {
    async run(roster, options, [session, ...words]) {
      const text = messageText(words, 'send SESSION TEXT');
      await deliver(roster, [findRecipient(roster, session)], { kind: 'Message', text });
    },
  },
  broadcast: { run: broadcast, options: { wake: { type: 'boolean' } } },
  reply: { run: reply },
  status: { run: status },
};

async function main([command, ...args]) {
  if (!command || ['help', '--help', '-h'].includes(command)) return process.stdout.write(help);
  if (Object.hasOwn(retiredCommands, command)) return print(retiredCommands[command]);
  if (command === 'codex' || command === 'claude') {
    throw new Error(`The ${command} launcher is no longer needed. Open ${command} as usual. ${nothingToDo}`);
  }
  const definition = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!definition && !['title', 'doctor'].includes(command)) throw new Error(`Unknown command ${command}. Run session-messaging --help.`);
  const retired = ['workspace', 'label', 'socket'];
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: {
      provider: { type: 'string' }, 'codex-socket': { type: 'string' }, help: { type: 'boolean', short: 'h' },
      ...Object.fromEntries(retired.map((name) => [name, { type: 'string' }])),
      ...(command === 'title' ? { clear: { type: 'boolean' } } : definition?.options),
    },
  });
  if (values.help) return process.stdout.write(help);
  for (const name of retired) if (values[name] !== undefined) process.stderr.write(`--${name} is no longer used. Sessions are grouped by project folder.\n`);
  const codexSocket = values['codex-socket'] && resolve(values['codex-socket']);

  if (command === 'doctor') {
    const { diagnose } = await import('./doctor.mjs');
    const report = await diagnose({ provider: values.provider, codexSocket });
    print(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
    return;
  }
  const self = currentSession(values.provider);
  if (!self && !definition?.anywhere) throw new Error(`Run ${command} from the shell tool of an open Codex or Claude Code session.`);
  if (command === 'title') return title(self, values, positionals);
  const roster = await openRoster({ self, codexSocket });
  try {
    await definition.run(roster, values, positionals);
  } finally {
    roster.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`Session messaging: ${error.message}\n`);
  process.exitCode = 1;
});
