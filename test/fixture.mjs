import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const nodeBinary = process.execPath;
const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

// Answers like the codex binary: it knows the daemon's socket and can queue without a daemon.
const codexBinary = `#!/bin/sh
case "$1 $2" in
  "app-server daemon") if [ ! -S "$FIXTURE/app.sock" ]; then echo "Error: failed to connect (os error \${CODEX_OS_ERROR:-2})" >&2; exit 1; fi; printf '{"status":"running","socketPath":"%s"}' "$FIXTURE/app.sock" ;;
  "queue --thread") if [ -n "$CODEX_OS_ERROR" ]; then echo "Error: failed to start (os error $CODEX_OS_ERROR)" >&2; exit 1; fi; printf '%s\\n%s' "$3" "$5" > "$FIXTURE/queued" ;;
  *) echo "codex-cli 0.0.0" ;;
esac
`;

const writeTo = (log) => (line) => appendFile(log, `${JSON.stringify({ timestamp: new Date().toISOString(), ...line })}\n`);

// A home folder with fake clients that publish sessions and take messages the way the real ones do.
export async function fixture(t) {
  const dir = await realpath(await mkdtemp('/tmp/session-messaging-test-'));
  const cwd = join(dir, 'work');
  const claudeRecords = join(dir, '.claude/sessions');
  const claudeLogs = join(dir, '.claude/projects/work');
  const codexLogs = join(dir, '.codex/sessions/2026/01/02');
  for (const path of [cwd, claudeRecords, claudeLogs, codexLogs, join(dir, 'bin')]) await mkdir(path, { recursive: true });
  await writeFile(join(dir, 'bin/codex'), codexBinary);
  await chmod(join(dir, 'bin/codex'), 0o755);
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups) cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  const threads = [];
  const app = { queued: [], hooks: [], beforeListing() {} };
  const http = createHttpServer();
  const sockets = new WebSocketServer({ server: http });
  sockets.on('connection', (client) => client.on('message', async (data) => {
    const { id, method, params } = JSON.parse(data);
    const open = threads.filter(({ closed }) => !closed);
    let result = {};
    let error;
    if (method === 'thread/loaded/list') {
      await app.beforeListing();
      result = { data: open.map((thread) => thread.id) };
    }
    if (method === 'thread/read') result = { thread: open.find((thread) => thread.id === params.threadId) };
    if (method === 'hooks/list') result = { data: [{ hooks: app.hooks }] };
    if (method === 'thread/queue/add') {
      if (threads.some((thread) => thread.id === params.threadId)) {
        app.queued.push({ threadId: params.threadId, text: params.input[0].text });
        result = { queuedSubmission: { id: params.clientUserMessageId } };
      } else error = { message: `no rollout found for thread id ${params.threadId}` };
    }
    if (id) client.send(JSON.stringify(error ? { id, error } : { id, result }));
  }));
  http.listen(join(dir, 'app.sock'));
  await once(http, 'listening');
  app.stop = () => {
    for (const client of sockets.clients) client.terminate();
    http.close();
  };
  cleanups.push(app.stop);

  async function codex({ id = randomUUID(), folder = cwd, busy = true, closed = false, name = null, ...thread } = {}) {
    const log = join(codexLogs, `rollout-2026-01-02T03-04-05-${id}.jsonl${closed ? '.zst' : ''}`);
    await writeFile(log, '');
    threads.push({ id, cwd: folder, name, preview: '', status: { type: busy ? 'active' : 'idle' }, source: 'cli', closed, ...thread });
    return { id, short: id.slice(-8), log, write: writeTo(log), env: { CODEX_THREAD_ID: id } };
  }

  async function claude({ id = randomUUID(), folder = cwd, status = 'busy', inbound = 'accept', running = true, ...record } = {}) {
    const log = join(claudeLogs, `${id}.jsonl`);
    await writeFile(log, '');
    const process = spawn('sleep', ['60']);
    cleanups.push(() => process.kill('SIGKILL'));
    const inbox = join(dir, `${process.pid}.sock`);
    const received = [];
    const session = { id, short: id.slice(-8), log, write: writeTo(log), received, inbound, env: { CLAUDE_CODE_SESSION_ID: id } };
    const server = createSocketServer((client) => {
      let data = '';
      client.setEncoding('utf8').on('data', (chunk) => { data += chunk; });
      client.on('end', async () => {
        if (!data) return;
        const { content } = JSON.parse(data).message;
        received.push(content);
        const preview = content.split('\n')[0].replace(/["[\]]/g, '');
        const line = {
          accept: { type: 'queue-operation', operation: 'enqueue', content },
          hold: { type: 'system', content: `Held peer message — preview: «${preview}» — not delivered to Claude` },
        }[session.inbound];
        if (line) await session.write(line);
      });
    });
    server.listen(inbox);
    await once(server, 'listening');
    cleanups.push(() => server.close());
    session.record = (changes) => writeFile(join(claudeRecords, `${process.pid}.json`), JSON.stringify({
      pid: process.pid, sessionId: id, cwd: folder, startedAt: Date.now(), updatedAt: Date.now(), version: '2.0.0',
      kind: 'interactive', entrypoint: 'cli', status, messagingSocketPath: inbox, ...record, ...changes,
    }));
    await session.record();
    if (!running) {
      process.kill('SIGKILL');
      await once(process, 'exit');
      server.close();
      // A session that crashed leaves its inbox behind, and nobody accepts connections there.
      spawnSync(nodeBinary, ['-e', `require('net').createServer().listen(${JSON.stringify(inbox)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    }
    return session;
  }

  function cli(session, ...args) {
    const env = { HOME: dir, FIXTURE: dir, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, ...session?.env };
    return new Promise((done) => {
      const child = execFile(nodeBinary, [entry, ...args], { cwd: session?.cwd ?? cwd, env, timeout: 15_000 }, async (error, stdout, stderr) => {
        // The clients add a command's output to the conversation log, where later commands look for it.
        if (session?.log && stdout) await appendFile(session.log, `${JSON.stringify({ type: 'tool_result', content: stdout })}\n`);
        done({ code: error ? error.code : 0, stdout, stderr });
      });
      child.stdin.end(session?.input);
    });
  }

  const queuedOffline = () => readFile(join(dir, 'queued'), 'utf8');
  return { dir, cwd, app, codex, claude, cli, queuedOffline };
}
