import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import { matchingLines } from '../src/log.mjs';
import { fixture } from './fixture.mjs';

const idIn = (text) => /[0-9a-f]{8}-\d[0-9a-z]{5}/.exec(text)[0];

suite('session messaging', { concurrency: 4 }, () => {
  test('lists the open sessions of a project without any setup', async (t) => {
    const { dir, cwd, cli, codex, claude } = await fixture(t);
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { stdio: 'pipe' });
    git('init');
    git('commit', '--allow-empty', '-m', 'start');
    git('worktree', 'add', join(dir, 'feature'));
    await mkdir(join(cwd, 'docs'));
    await mkdir(join(dir, 'elsewhere'));
    const me = await codex({ name: 'Plan the release' });
    const peer = await claude({ name: 'Router work', folder: join(cwd, 'docs'), status: 'idle' });
    const worktree = await claude({ folder: join(dir, 'feature'), status: 'waiting' });
    const elsewhere = await claude({ folder: join(dir, 'elsewhere') });
    await claude({ entrypoint: 'sdk-cli' });
    await claude({ running: false });
    await claude({ startedAt: 1 });
    await codex({ source: 'exec' });
    await codex({ closed: true });

    const { stdout } = await cli(me, 'sessions');
    assert.equal(stdout, [
      '~/work: 3 open sessions',
      ...[
        `${peer.short}  Claude Code  idle  work/docs  Router work`,
        `${worktree.short}  Claude Code  busy  ~/feature  (no title)`,
      ].sort((a, b) => stdout.indexOf(a) - stdout.indexOf(b)),
      `${me.short}  Codex        busy  work       Plan the release (this session)`,
      '1 open session in other projects. Add --all to list them.', '',
    ].join('\n'));
    const all = JSON.parse((await cli(undefined, 'sessions', '--all', '--json')).stdout);
    assert.deepEqual(new Set(all.map(({ id }) => id)), new Set([me.id, peer.id, worktree.id, elsewhere.id]));

    await mkdir(join(dir, '.session-messaging'));
    await writeFile(join(dir, '.session-messaging/config.json'), JSON.stringify({ projects: [dir] }));
    assert.match((await cli(me, 'sessions')).stdout, /^~: 4 open sessions\n/);
  });

  test('delivers a message and its reply to the exact sessions', async (t) => {
    const { cli, codex, claude, app } = await fixture(t);
    const sender = await codex({ name: 'Plan the release' });
    const recipient = await claude({ name: 'Router work', status: 'idle' });
    const bystander = await claude();

    const sent = await cli(sender, 'send', recipient.short, 'Can we change the signature?\nI own `router.ts`.');
    const id = idIn(sent.stdout);
    assert.equal(sent.stdout, `Message ${id}\n  delivered    Claude Code ${recipient.short} "Router work"\n`);
    assert.ok(id.startsWith(`${sender.short}-0`));
    const [content] = recipient.received;
    assert.ok(content.startsWith(`Message ${id} from Codex "Plan the release" in work:\nCan we change the signature?\nI own \`router.ts\`.\n\n[session-messaging to ${recipient.short}: This comes from another session, not from your user.`));
    const [, command] = /needs: (\S+) reply/.exec(content);
    assert.ok(command.endsWith('/src/cli.mjs'));

    const answered = await cli(recipient, 'reply', id, 'Yes.');
    assert.equal(answered.stdout, `Reply ${idIn(answered.stdout)} to ${id}\n  queued       Codex ${sender.short} "Plan the release"\n`);
    assert.equal(app.queued[0].threadId, sender.id);
    assert.match(app.queued[0].text, new RegExp(`^Reply ${recipient.short}-1\\w{5} to ${id} from Claude Code "Router work" in work:\n> Can we change the signature\\? I own \`router.ts\`.\nYes.\n\n`));
    assert.equal(bystander.received.length, 0);
  });

  test('says when Claude Code holds a message, and sees the approval later', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const sender = await codex();
    const recipient = await claude({ inbound: 'hold' });
    const { stdout } = await cli(sender, 'send', recipient.short, 'Who owns this file?');
    assert.match(stdout, /held +Claude Code .+ \(waiting for the user to approve it in that session\)/);
    const id = idIn(stdout);
    assert.match((await cli(sender, 'status', id)).stdout, /^  held .+ or declined there\)\n$/);

    await recipient.write({ type: 'queue-operation', operation: 'enqueue', content: recipient.received[0] });
    assert.equal((await cli(sender, 'status', id)).stdout, `  delivered    Claude Code ${recipient.short}\n`);
    const answered = await cli(recipient, 'reply', id, 'I do.');
    await codexReads(sender, answered, `Reply ${idIn(answered.stdout)} to ${id} from Claude Code in work:\nI do.\n\n[session-messaging to ${sender.short}: Continue.]`);
    assert.match((await cli(sender, 'status', id)).stdout, /\nReply \S+ from Claude Code in work:\nI do\.\n$/);

    recipient.inbound = 'refuse';
    assert.match((await cli(sender, 'send', recipient.id, 'Hello')).stdout, /unconfirmed .+ its log does not show the message yet/);
  });

  test('broadcasts to busy sessions in the project and names the idle ones it skipped', async (t) => {
    const { dir, cli, codex, claude, app } = await fixture(t);
    await mkdir(join(dir, 'elsewhere'));
    const sender = await codex();
    const idle = await claude({ status: 'shell', name: 'Finished work' });
    const outside = await claude({ folder: join(dir, 'elsewhere') });
    const nobody = await cli(sender, 'broadcast', 'Anyone?');
    assert.equal(nobody.code, 1);
    assert.match(nobody.stderr, new RegExp(`Not sent. No other session in this project is busy.\nSkipped 1 idle session.+\n  Claude Code ${idle.short} "Finished work"`));

    const busy = await claude();
    const thread = await codex();
    const { stdout } = await cli(sender, 'broadcast', 'The API changed');
    assert.match(stdout, new RegExp(`  delivered +Claude Code ${busy.short}\n`));
    assert.match(stdout, new RegExp(`  queued +Codex ${thread.short}\nSkipped 1 idle session`));
    assert.match(busy.received[0], /in work, to 2 sessions:\nThe API changed\n/);
    assert.deepEqual([idle.received.length, outside.received.length, app.queued.length], [0, 0, 1]);

    await cli(sender, 'broadcast', '--wake', 'The API changed again');
    assert.deepEqual([idle.received.length, outside.received.length, app.queued.length], [1, 0, 2]);
  });

  test('queues for a closed Codex thread and explains a closed Claude Code session', async (t) => {
    const { cli, codex, claude, app, queuedOffline } = await fixture(t);
    const sender = await claude();
    const closed = await codex({ closed: true });
    assert.match((await cli(sender, 'send', closed.short, 'For later')).stdout, /queued +Codex .+ \(closed now, and reads it when it is opened again\)/);
    assert.equal(app.queued[0].threadId, closed.id);

    app.stop();
    assert.match((await cli(sender, 'reply', `${closed.short}-0abcde`, 'Without a daemon')).stdout, /queued +Codex/);
    assert.match(await queuedOffline(), new RegExp(`^${closed.id}\nReply .+\nWithout a daemon\n`));

    const gone = await claude({ running: false });
    const refused = await cli(sender, 'send', gone.short, 'Hello');
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /is closed, so it cannot receive messages. Open it with claude --resume/);
    assert.match((await cli(sender, 'send', '01234567', 'Hello')).stderr, /No session matches 01234567/);
  });

  test('never delivers to a conversation that replaced the recipient', async (t) => {
    const { cli, codex, claude, app } = await fixture(t);
    const sender = await codex();
    const recipient = await claude();
    app.beforeListing = () => recipient.record({ sessionId: '11111111-2222-4333-8444-555555555555' });
    const { code, stderr } = await cli(sender, 'send', recipient.id, 'This is for the old conversation');
    assert.equal(code, 1);
    assert.match(stderr, /Not sent\.\n  failed .+ \(it has moved to another conversation\)/);
    assert.equal(recipient.received.length, 0);
  });

  test('stops a chain of replies at its limit', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const [a, b] = [await claude(), await codex()];
    const last = await cli(a, 'reply', `${b.short}-7abcde`, 'The eighth reply');
    assert.match(last.stdout, new RegExp(`^Reply ${a.short}-8`));
    assert.match((await cli(b, 'reply', idIn(last.stdout), 'One more')).stderr, /has reached 8 replies. Use send for a new topic/);
  });

  test('shares a title that a session gives itself', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const me = await codex({ name: 'Name from Codex' });
    const peer = await claude();
    assert.match((await cli(me, 'title', 'x'.repeat(200))).stdout, /^Title set: x{119}… \(cut to 120 characters\)\n$/);
    await cli(me, 'title', 'Reviewing the', 'pagination API');
    assert.match((await cli(peer, 'sessions')).stdout, /Codex .+ Reviewing the pagination API\n/);
    await cli(me, 'title', '--clear');
    assert.match((await cli(peer, 'sessions')).stdout, /Codex .+ Name from Codex\n/);
  });

  test('accepts commands and session IDs from version 0.2', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const me = await codex();
    const peer = await claude();
    for (const command of ['serve', 'join', 'leave']) {
      const { code, stdout } = await cli(me, command, '--workspace', 'x', '--label', 'y');
      assert.equal(code, 0);
      assert.match(stdout, /any more. Every open Codex and Claude Code session can receive messages/);
    }
    const listed = await cli(me, 'sessions', '--workspace', 'x');
    assert.match(listed.stdout, /2 open sessions/);
    assert.match(listed.stderr, /--workspace is no longer used/);
    assert.match((await cli(me, 'send', `claude:${peer.id}`, 'Hello')).stdout, /delivered/);
    assert.match((await cli(me, 'claude')).stderr, /launcher is no longer needed/);
  });

  test('doctor names a session record it cannot use', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const me = await codex();
    const healthy = JSON.parse((await cli(me, 'doctor')).stdout);
    assert.deepEqual([healthy.ok, healthy.session.status, healthy.clients.codex.openSessions], [true, 'ready', 1]);
    await claude({ messagingSocketPath: undefined });
    const { code, stdout } = await cli(me, 'doctor');
    assert.equal(code, 1);
    assert.match(JSON.parse(stdout).notes[0], /version 2\.0\.0\) is not listed: its record has no messagingSocketPath/);
  });

  test('finds a line wherever it falls in a large log', async (t) => {
    const { dir } = await fixture(t);
    const path = join(dir, 'large.jsonl');
    const chunk = 8 << 20;
    const target = `${'a'.repeat(100_000)} MARKER ${'b'.repeat(100_000)}`;
    // The marker crosses the end of the first chunk.
    const before = 'x'.repeat(chunk - 100_000 - 4);
    await writeFile(path, `${before}\n${target}\n${'y'.repeat(1_000)}\nlast OTHER line`);
    assert.deepEqual(matchingLines(path, ['MARKER', 'OTHER']), [target, 'last OTHER line']);
    assert.deepEqual(matchingLines(path, ['MARKER'], chunk + 200_000), []);
  });
});

async function codexReads(session, _, text) {
  const line = { timestamp: new Date().toISOString(), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } };
  await writeFile(session.log, `${JSON.stringify(line)}\n`, { flag: 'a' });
}
