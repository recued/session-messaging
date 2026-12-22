import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { claudeLogs, claudeWork } from './claude.mjs';
import { codexLog, codexWork } from './codex.mjs';
import { entriesIn, matchingLines } from './log.mjs';
import { age } from './message.mjs';
import { displayPath, git, inside, real } from './projects.mjs';

const HOUR_MS = 3_600_000;
const WORKERS = 4;
// Each file is a separate search through the logs, and a commit can change hundreds.
const MAX_FILES = 10;
// How much each sign says about a session, from the strongest to the weakest.
const SIGNS = { committed: 5, edited: 5, used: 1, read: 1, mentioned: 1 };

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The logs are JSON, which writes some characters differently.
const escaped = (text) => JSON.stringify(text).slice(1, -1);

// A command names a file by its full path, by its path in another worktree, or by the last part of
// it. The last part, such as src/index.ts, can be in many folders, so the rest has to be there too.
function fileMatcher(path, root) {
  const names = relative(root, path).split('/');
  const end = '(?![\\w-]|\\.\\w)';
  const whole = names.length > 1 ? names.join('/') : join(basename(root), names[0]);
  const parts = names.length > 1 ? names.slice(1, -1).map((name, index) => index + 1) : [0];
  return {
    marker: escaped(names.slice(-2).join('/')),
    whole: new RegExp(`(?<![\\w.-])${literal(whole)}${end}`),
    parts: parts.map((from) => ({
      rest: names.slice(0, from).join('/'), last: new RegExp(`(?<![\\w./-])(?:\\./)?${literal(names.slice(from).join('/'))}${end}`),
    })),
  };
}

const mentions = (text, { whole, parts }, surroundings) => (
  whole.test(text) || parts.some(({ rest, last }) => last.test(text) && surroundings.includes(rest))
);

async function fileAt(typed, project) {
  // Only the folder, because the file itself can be a link to one with another name.
  const path = join(real(dirname(typed)), basename(typed));
  let folder = path;
  while (!existsSync(folder) || !statSync(folder).isDirectory()) folder = dirname(folder);
  const root = await git(folder, 'rev-parse', '--show-toplevel').then(real, () => (inside(project, path) ? project : dirname(path)));
  if (path === root) throw new Error(`${displayPath(path)} is a whole project. Name a file or a folder in it.`);
  return fileMatcher(path, root);
}

// The user's Git settings can add signatures to the output and escape accents in file names.
const show = (folder, ...args) => git(folder, '-c', 'core.quotePath=false', 'show', '--no-show-signature', ...args);

// A commit command has the message in it. If no session has that, the files of the commit are a hint.
async function commitAt(revision, folders) {
  for (const folder of folders) {
    const details = await show(folder, '--no-patch', '--format=%h%n%at%n%ct%n%s', `${revision}^{commit}`, '--').catch(() => undefined);
    if (!details) continue;
    const [id, authored, committed, subject = ''] = details.split('\n');
    const root = real(await git(folder, 'rev-parse', '--show-toplevel'));
    const changed = (await show(root, '--name-only', '--format=', '-m', '--first-parent', id)).split('\n').filter(Boolean);
    const files = changed.slice(0, MAX_FILES).map((file) => fileMatcher(join(root, file), root));
    // A shell command can write quotes in another way, so look for the longest part without them.
    const message = subject.split(/["'`\\$]/).sort((a, b) => b.length - a.length)[0].trim();
    // A rebase commits again, and keeps the time when the work was done.
    const times = { time: authored * 1_000, until: committed * 1_000 + 999 };
    return {
      name: `commit ${id} "${subject}"`,
      searches: [
        { ...times, message, object: 'it', markers: message ? [message] : [] },
        { ...times, files, object: 'its files', markers: files.map(({ marker }) => marker) },
      ],
    };
  }
  return undefined;
}

// Agents name a line as src/router.ts:42, and use paths from the top of the repository while their
// shell is in a folder below it.
function locate(word, folders) {
  const paths = [word, word.replace(/:\d+(?::\d+)?$/, '')].flatMap((path) => folders.map((folder) => resolve(folder, path)));
  return paths.find(existsSync) ?? paths.findLast((path) => existsSync(dirname(path))) ?? paths.at(-1);
}

// Decides what the words name: a commit, files, or else a topic.
export async function subjectOf(words, { cwd, folders, project }) {
  const now = { time: Date.now(), until: Infinity };
  const name = words.join(' ').trim();
  const top = await git(cwd, 'rev-parse', '--show-toplevel').catch(() => project);
  const paths = words.map((word) => locate(word, [cwd, top, project]));
  // Several plain words are a topic, even if there are folders with these names.
  const exist = paths.every(existsSync) && (words.length === 1 || /[./]/.test(name));
  if (/^(?:[0-9a-f]{7,40}|HEAD(?:[~^]\d*)*)$/i.test(name) && !exist) {
    const commit = await commitAt(name, folders);
    if (commit) return commit;
  }
  if (exist || /^(?!\w+:\/\/)\S+\/\S+$/.test(name)) {
    const files = await Promise.all(paths.slice(0, MAX_FILES).map((path) => fileAt(path, project)));
    return { name, searches: [{ ...now, files, object: words.length === 1 ? 'it' : 'them', markers: files.map(({ marker }) => marker) }] };
  }
  const terms = name.toLowerCase().split(/\s+/);
  const longest = escaped(terms.toSorted((a, b) => b.length - a.length)[0]);
  const markers = new Set([longest, longest.toUpperCase(), longest[0].toUpperCase() + longest.slice(1)]);
  // From the start of a word, so that "release" also finds "released" and "ui" does not find "build".
  return { name: `"${name}"`, searches: [{ ...now, terms: terms.map((term) => new RegExp(`(?<![a-z\\d])${literal(term)}`, 'i')), object: 'it', markers: [...markers] }] };
}

// Asking who worked on a file, or writing to another session about it, is not work on it.
const MESSAGING = /(?:session-messaging|cli\.mjs|\$\{?\w+\}?)["']?\s+(?:who|send|broadcast|reply)\b/;
const RECEIVED = /<cross-session-message|\[session-messaging to /;

function signsIn({ sign, path, text }, { files, message, terms }, cwd) {
  const [own] = text?.split(MESSAGING) ?? [''];
  if (terms) return terms.every((term) => term.test(own)) && !RECEIVED.test(own) ? ['mentioned'] : [];
  if (sign === 'mentioned') return [];
  // A short message, such as "Fix tests", is also in commands that have nothing to do with the commit.
  if (message) return own.includes(message) && (message.length > 20 || /\bcommit\b/.test(own)) ? ['committed'] : [];
  return files.filter((file) => mentions(path ?? own, file, `${own}\n${cwd}`)).map(() => sign);
}

// Reads from the logs of a session what it did with a subject, and when it last did so.
function workOn({ client, id, cwd }, { markers, time, until, ...search }) {
  const logs = client === 'claude' ? claudeLogs(id) : [codexLog(id)?.path].filter((path) => path?.endsWith('.jsonl'));
  const read = client === 'claude' ? claudeWork : codexWork;
  const last = {};
  let score = 0;
  for (const log of logs) {
    for (const entry of entriesIn(matchingLines(log, markers))) {
      const at = Date.parse(entry.timestamp);
      if (!(at <= until)) continue;
      for (const sign of read(entry).flatMap((work) => signsIn(work, search, entry.cwd ?? cwd))) {
        last[sign] = Math.max(last[sign] ?? 0, at);
        score += SIGNS[sign] / (1 + Math.abs(time - at) / HOUR_MS);
      }
    }
  }
  return { score, last };
}

// Describes the strongest sign, and weaker ones only if they are more recent.
function describe(last, object) {
  const descriptions = [];
  let latest = 0;
  for (const sign of Object.keys(SIGNS)) {
    if (!(last[sign] > latest) || age(last[sign]) === age(latest)) continue;
    latest = last[sign];
    descriptions.push(`${sign} ${object} ${age(latest)}`);
  }
  return descriptions.join(', ');
}

if (!isMainThread) parentPort.on('message', (session) => parentPort.postMessage(workOn(session, workerData)));

// The logs of the open sessions can have several GB, so a few threads share them.
async function searchLogs(sessions, search) {
  const waiting = [...sessions];
  const found = [];
  await Promise.all(waiting.slice(0, WORKERS).map(async () => {
    const worker = new Worker(new URL(import.meta.url), { workerData: search });
    try {
      for (let session = waiting.shift(); session; session = waiting.shift()) {
        worker.postMessage(session);
        const [{ score, last }] = await once(worker, 'message');
        if (score) found.push({ session, score, did: describe(last, search.object) });
      }
    } finally {
      await worker.terminate();
    }
  }));
  return found.sort((a, b) => b.score - a.score);
}

// Returns the sessions that worked on a subject, the one that probably knows most about it first.
export async function whoWorkedOn({ searches }, sessions) {
  for (const search of searches.filter(({ markers }) => markers.length)) {
    const found = await searchLogs(sessions, search);
    if (found.length) return found;
  }
  return [];
}
