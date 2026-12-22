#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { text as readAll } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { claudeLog, sendToClaude } from './claude.mjs';
import { codexLog, sendToCodex } from './codex.mjs';
import { matchingLines, textsIn } from './log.mjs';
import {
  addressedTo, age, composeMessage, cut, MAX_REPLIES, MAX_TEXT_LENGTH, newMessageId, parseMessageId, quoteOf, receivedMessages, shortId,
} from './message.mjs';
import { changeHooks } from './hooks.mjs';
import { openQuestions, questionList } from './inbox.mjs';
import { version } from './manifest.mjs';
import { displayPath } from './projects.mjs';
import { clearTitle, currentSession, describeSession, matchSession, openRoster, setTitle } from './roster.mjs';
import { subjectOf, whoWorkedOn } from './who.mjs';

const entry = fileURLToPath(import.meta.url);
const help = `Usage
  session-messaging sessions [--all] [--json]
  session-messaging who PATH | COMMIT | WORDS [--all]
  session-messaging send SESSION TEXT [--ask]
  session-messaging broadcast TEXT [--ask] [--wake]
  session-messaging reply MESSAGE_ID TEXT [--ask]
  session-messaging inbox
  session-messaging status MESSAGE_ID
  session-messaging title TEXT | title --clear
  session-messaging hooks install | hooks remove
  session-messaging doctor

Run these from the shell tool of an open Codex or Claude Code session. Every open session can
receive messages. There is nothing to start and nothing to join.

sessions   Lists the open sessions in this project. --all adds the other projects.
who        Finds the open sessions that worked on a file, a commit, or a topic. The one that knows
           most about it comes first, so one message is usually enough.
send       SESSION is an ID from the list. A closed Codex session also works.
broadcast  Reaches the busy sessions in this project. --wake adds the idle ones.
--ask      Marks the message as a question. It stays in the recipient's inbox until answered.
TEXT       Put it in single quotes. Double quotes also work for text without backticks and dollar
           signs, which the shell would replace. Use - to read it from standard input.
inbox      Lists the questions this session has not answered.
status     Shows whether each recipient has the message, and the replies to it.
hooks      Shows open questions again when a session resumes or its client compacts it. In Claude
           Code, it also adds the open Codex sessions to the result of ListAgents.

--provider codex|claude  Choose the client if the shell has the environment of both.
--codex-socket PATH      Use a local Codex App Server other than the daemon.
--version                Print the version.`;

const nothingToDo = 'Every open Codex and Claude Code session can receive messages. Run sessions to see them.';
const retiredCommands = {
  serve: `There is no broker to start any more. ${nothingToDo}`,
  join: `There is nothing to join any more. ${nothingToDo}`,
  leave: `There is nothing to leave any more. ${nothingToDo}`,
};
const details = {
  held: 'waiting for the user to approve it in that session',
  unconfirmed: 'written to its inbox, but its log does not show the message yet',
  unlisted: 'closed, or open outside the Codex daemon. It reads the message when it is opened again or gets its next prompt',
};

// A reader such as head can close the pipe before the end of the output.
for (const stream of [process.stdout, process.stderr]) stream.on('error', (error) => { if (error.code !== 'EPIPE') throw error; });
const print = (text) => process.stdout.write(`${text}\n`);
const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;
const quoted = (path) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

// Permission rules match the first word of a command, so messages name the installed command. A checkout
// that is not on the PATH needs its full path.
function ownCommand() {
  const installed = (process.env.PATH ?? '').split(delimiter).map((folder) => join(folder, 'session-messaging')).find(existsSync);
  return installed && realpathSync(installed) === entry ? 'session-messaging' : quoted(entry);
}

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

const received = (log, id) => receivedMessages(matchingLines(log, [addressedTo(id)]), id);

const isDenied = ({ code }) => ['EPERM', 'EACCES', 'EROFS'].includes(code);

function reasonFor(error) {
  if (isDenied(error)) return 'the sandbox of this shell blocked the connection. Run the command outside the sandbox';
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

// Single quotes, because the shell would run a command that a message mentions in backticks.
const commandFor = (codexSocket, ...args) => `${[ownCommand(), ...args].join(' ')} 'TEXT'${codexSocket ? ` --codex-socket ${quoted(codexSocket)}` : ''}`;

async function deliver({ me, codex, codexSocket }, recipients, { kind, text, depth, replyTo, quote, broadcast }) {
  const id = newMessageId(me.id, depth);
  const replyCommand = commandFor(codexSocket, 'reply', id);
  const results = await Promise.all(recipients.map(async (to) => {
    const content = composeMessage({
      kind, id, replyTo, from: me, to, audience: broadcast && recipients.length, quote, text, replyCommand,
    });
    try {
      const state = to.client === 'claude' ? await sendToClaude(to, id, content) : await sendToCodex(codex, to.id, content);
      return { to, state, detail: to.closed ? details.unlisted : details[state] };
    } catch (error) {
      return { to, state: 'failed', detail: reasonFor(error) };
    }
  }));
  const lines = results.map(({ to, state, detail }) => `  ${state.padEnd(11)}  ${describeSession(to)}${detail ? ` (${detail})` : ''}`);
  if (results.every(({ state }) => state === 'failed')) throw new Error(`Not sent.\n${lines.join('\n')}`);
  print([`${kind} ${id}${replyTo ? ` to ${replyTo}` : ''}`, ...lines].join('\n'));
}

const MAX_FOUND = 5;

// Broadcasting a question to find out whom to ask wakes and distracts every session. The logs of
// the sessions already have the answer.
async function who({ me, project: here, sessions, notes, codexSocket }, { all }, words) {
  if (!words.join('').trim()) throw new Error('Use who PATH, who COMMIT, or who WORDS');
  const candidates = sessions.filter(({ id, scripted }) => !scripted || id === me?.id);
  const searched = candidates.filter(({ project }) => all || project === here);
  const subject = await subjectOf(words, { cwd: process.cwd(), folders: new Set([process.cwd(), ...searched.map(({ cwd }) => cwd)]), project: here });
  const found = await whoWorkedOn(subject, searched);
  const shown = found.slice(0, MAX_FOUND).map(({ session, did }) => ({
    ...session, title: `${cut(session.title, 60) ?? '(no title)'}${session.id === me?.id ? ' (this session)' : ''}`, did,
  }));
  const width = Math.max(...shown.map(({ title }) => title.length));
  for (const { id, clientName, title, did } of shown) print(`${shortId(id)}  ${clientName.padEnd(11)}  ${title.padEnd(width)}  ${did}`);
  if (found.length > shown.length) print(`${count(found.length - shown.length, 'more session')} did less with it.`);
  const other = shown.find(({ id }) => id !== me?.id);
  if (other) print(`Ask with: ${commandFor(codexSocket, 'send', shortId(other.id))} --ask`);
  else print(`No ${shown.length ? 'other ' : ''}open session in ${all ? 'any project' : displayPath(here)} worked on ${subject.name}.`);
  const others = candidates.length - searched.length;
  if (others && !other) print(`${count(others, 'open session')} in other projects. Add --all to search them too.`);
  for (const note of notes) process.stderr.write(`${note}\n`);
}

function listSessions({ me, project: here, sessions, notes, hint }, { all, json }) {
  for (const note of hint ? [...notes, hint] : notes) process.stderr.write(`${note}\n`);
  const visible = sessions.filter(({ id, scripted }) => !scripted || id === me?.id);
  const shown = visible.filter(({ project }) => all || project === here);
  if (json) {
    print(JSON.stringify(shown.map(({ client, id, busy, title = null, project, folder, cwd }) => ({
      id, shortId: shortId(id), client, state: busy ? 'busy' : 'idle', title, project, folder, cwd, current: id === me?.id,
    })), null, 2));
    return;
  }
  if (!shown.length) print(`No open sessions in ${displayPath(here)}.`);
  for (const [path, members] of Map.groupBy(shown, ({ project }) => project)) {
    const width = Math.max(...members.map(({ folder }) => folder.length));
    print(`${displayPath(path)}: ${count(members.length, 'open session')}`);
    for (const { id, clientName, busy, folder, title = '(no title)' } of members) {
      print(`${shortId(id)}  ${clientName.padEnd(11)}  ${busy ? 'busy' : 'idle'}  ${folder.padEnd(width)}  ${title}${id === me?.id ? ' (this session)' : ''}`);
    }
  }
  const others = visible.length - shown.length;
  if (others) print(`${count(others, 'open session')} in other projects. Add --all to list them.`);
}

async function send(roster, { ask }, [session, ...words]) {
  const text = messageText(words, 'send SESSION TEXT');
  await deliver(roster, [findRecipient(roster, session)], { kind: ask ? 'Question' : 'Message', text });
}

async function broadcast(roster, { ask, wake }, words) {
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
  await deliver(roster, recipients, { kind: ask ? 'Question' : 'Message', text, broadcast: true });
  if (skipped.length) print(skipped.join('\n'));
  // A session that could not be listed did not get the message either.
  for (const note of notes) process.stderr.write(`${note}\n`);
}

async function reply(roster, { ask }, [messageId, ...words]) {
  const text = messageText(words, 'reply MESSAGE_ID TEXT');
  const { sender, depth } = parseMessageId(messageId);
  // The last reply in a chain cannot be a question, because nobody could answer it.
  if (depth + (ask ? 1 : 0) >= MAX_REPLIES) throw new Error(`This exchange has reached ${MAX_REPLIES} replies. Use send for a new topic.`);
  if (sender === shortId(roster.me.id)) throw new Error('This session sent that message itself. Reply to an answer, or use send.');
  const to = findRecipient(roster, sender);
  const log = ownLog(roster.me);
  const original = log && received(log, roster.me.id).get(messageId);
  await deliver(roster, [to], { kind: ask ? 'Question' : 'Reply', text, depth: depth + 1, replyTo: messageId, quote: quoteOf(original) });
}

// The sender's own log has the list that send or broadcast printed. Each recipient's log shows
// whether the message has arrived since then.
function status(me, options, [messageId = '']) {
  parseMessageId(messageId);
  const log = ownLog(me);
  const pattern = new RegExp(`^(?:Question|Message|Reply) ${messageId}(?: to \\S+)?\\n((?:  \\w+ +(?:Codex|Claude Code) [0-9a-f]{8}.*\\n?)+)`, 'm');
  const sent = log ? [...textsIn(matchingLines(log, [messageId]))] : [];
  // Codex can store a command's output as JSON inside a string, with its line breaks escaped.
  const list = sent.map(({ text }) => pattern.exec(text.replaceAll('\\n', '\n'))?.[1]).find(Boolean);
  if (!list) throw new Error(`This session has no record of sending ${messageId}.`);
  for (const [, state, name, id] of list.matchAll(/^  (\w+) +(Codex|Claude Code) ([0-9a-f]{8})/gm)) {
    const target = name === 'Codex' ? codexLog(id)?.path : claudeLog(id);
    const lines = target?.endsWith('.jsonl') ? [...matchingLines(target, [messageId])] : [];
    const arrived = lines.some((line) => line.includes(addressedTo(id)));
    const now = arrived ? 'delivered' : state === 'unconfirmed' && lines.length ? 'held' : state;
    print(`  ${now.padEnd(11)}  ${name} ${id}${details[now] ? ` (${now === 'held' ? `${details.held}, or declined there` : details[now]})` : ''}`);
  }
  for (const { id, kind, from, replyTo, text } of received(log, me.id).values()) {
    if (replyTo === messageId) print(`${kind} ${id} from ${from}:\n${text}`);
  }
}

function title({ id }, { clear }, words) {
  if (clear) {
    clearTitle(id);
    print('Title cleared.');
    return;
  }
  const text = words.join(' ').trim();
  if (!text) throw new Error('Use title TEXT or title --clear');
  print(`Title set: ${setTitle(id, text)}`);
}

function inbox(me) {
  const log = ownLog(me);
  print(questionList(log ? openQuestions(log, me.id) : []));
}

// Claude Code lists its own sessions with their names, so Claude cannot see there which one to ask,
// or that Codex sessions are open too.
async function addToSessionList(id) {
  const roster = await openRoster({ self: { client: 'claude', clientName: 'Claude Code', id } });
  roster.close();
  const codex = roster.sessions.filter(({ client, scripted, project }) => client === 'codex' && !scripted && project === roster.project);
  const additionalContext = [
    `To find out which session worked on a file, a commit, or a topic, run: ${ownCommand()} who PATH, who COMMIT, or who WORDS. One message to that session is then enough.`,
    ...(codex.length ? [`This list leaves out ${count(codex.length, 'open Codex session')} in this project:`] : []),
    ...codex.map((session) => `  ${describeSession(session)}`),
    ...(codex.length ? [`To write to one, run: ${commandFor(undefined, 'send', 'ID')}`] : []),
  ].join('\n');
  print(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext } }));
}

// Runs inside the conversations of the user, so a problem here must stay silent.
async function runHook() {
  try {
    const { hook_event_name: event, session_id: id, transcript_path: log } = JSON.parse(await readAll(process.stdin));
    if (event === 'PostToolUse') await addToSessionList(id);
    else process.stdout.write(questionList(openQuestions(log, id), { hook: ownCommand() }));
  } catch {
    // Without a readable log there are no questions to show.
  }
}

async function hooks([action]) {
  if (action === 'run') await runHook();
  else if (action === 'install' || action === 'remove') print(changeHooks(action, entry).join('\n'));
  else throw new Error('Use hooks install or hooks remove');
}

async function doctor({ provider, codexSocket }) {
  const { diagnose } = await import('./doctor.mjs');
  const report = await diagnose({ provider, codexSocket });
  print(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

const flag = { type: 'boolean' };
const commands = {
  sessions: { run: listSessions, options: { all: flag, json: flag }, roster: true, anywhere: true },
  who: { run: who, options: { all: flag }, roster: true, anywhere: true },
  send: { run: send, options: { ask: flag }, roster: true },
  broadcast: { run: broadcast, options: { ask: flag, wake: flag }, roster: true },
  reply: { run: reply, options: { ask: flag }, roster: true },
  inbox: { run: inbox },
  status: { run: status },
  title: { run: title, options: { clear: flag } },
  hooks: {},
};

async function main([command, ...args]) {
  if (Number.parseInt(process.versions.node, 10) < 22) throw new Error(`Node.js 22 or newer is needed. This is ${process.version}.`);
  if (!command || ['help', '--help', '-h'].includes(command)) return print(help);
  if (['version', '--version', '-v'].includes(command)) return print(version);
  if (Object.hasOwn(retiredCommands, command)) return print(retiredCommands[command]);
  if (command === 'codex' || command === 'claude') {
    throw new Error(`The ${command} launcher is no longer needed. Open ${command} as usual. ${nothingToDo}`);
  }
  const definition = Object.hasOwn(commands, command) ? commands[command] : undefined;
  if (!definition && command !== 'doctor') throw new Error(`Unknown command ${command}. Run session-messaging --help.`);
  const retiredOptions = ['workspace', 'label', 'socket'];
  const { values: { 'codex-socket': socket, ...values }, positionals } = parseArgs({
    // A message can start with a dash, for example a list. No option contains a space, so mark it as text.
    args: args.map((arg) => (/^-\S*\s/.test(arg) ? `\0${arg}` : arg)),
    allowPositionals: true, options: {
      provider: { type: 'string' }, 'codex-socket': { type: 'string' }, help: { type: 'boolean', short: 'h' },
      ...Object.fromEntries(retiredOptions.map((name) => [name, { type: 'string' }])), ...definition?.options,
    },
  });
  if (values.help) return print(help);
  for (const name of retiredOptions) {
    if (values[name] !== undefined) process.stderr.write(`--${name} is no longer used. Sessions are grouped by project folder.\n`);
  }
  const codexSocket = socket && resolve(socket);
  if (command === 'doctor') return doctor({ provider: values.provider, codexSocket });
  if (command === 'hooks') return hooks(positionals);

  const self = currentSession(values.provider);
  if (!self && !definition.anywhere) throw new Error(`Run ${command} from the shell tool of an open Codex or Claude Code session.`);
  const words = positionals.map((word) => word.replace('\0', ''));
  if (words.at(-1) === '-') words[words.length - 1] = await readAll(process.stdin);
  if (!definition.roster) return definition.run(self, values, words);
  const roster = await openRoster({ self, codexSocket });
  try {
    await definition.run(roster, values, words);
  } finally {
    roster.close();
  }
}

main(process.argv.slice(2)).catch((error) => {
  const message = isDenied(error) && error.path
    ? `Access to ${displayPath(error.path)} was denied. If this shell has a sandbox, run the command outside it.` : error.message;
  process.stderr.write(`Session messaging: ${message}\n`);
  process.exitCode = 1;
});
