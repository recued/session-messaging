import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { appendFile, chmod, lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { matchingLines } from '../src/log.mjs';
import { fixture } from './fixture.mjs';

const idIn = (text) => /[0-9a-f]{8}-\d[0-9a-z]{5}/.exec(text)[0];
const gitIn = (folder) => (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', folder, ...args], { stdio: 'pipe', encoding: 'utf8' });
const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString();
const claudeCall = (hours, name, input) => ({ timestamp: hoursAgo(hours), type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } });
const codexCall = (hours, input) => ({ timestamp: hoursAgo(hours), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input } });

suite('session messaging', { concurrency: 4 }, () => {
  test('lists the open sessions of a project without any setup', async (t) => {
    const { dir, cwd, cli, codex, claude } = await fixture(t);
    const git = gitIn(cwd);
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

  test('finds the project whatever the shell and the config file look like', async (t) => {
    const { dir, cwd, cli, claude } = await fixture(t);
    await mkdir(join(dir, 'other'));
    for (const folder of [cwd, join(dir, 'other')]) execFileSync('git', ['-C', folder, 'init'], { stdio: 'pipe' });
    const me = await claude();
    const elsewhere = await claude({ folder: join(dir, 'other') });
    // Git sets this for its hooks, and it would name one repository for every folder.
    me.env.GIT_DIR = join(cwd, '.git');
    assert.match((await cli(me, 'sessions')).stdout, /^~\/work: 1 open session\n/);

    const config = join(dir, '.session-messaging/config.json');
    await mkdir(join(dir, '.session-messaging'));
    await writeFile(config, '{ "projects": "~/work" }');
    const { code, stderr } = await cli(me, 'sessions');
    assert.deepEqual([code, stderr], [1, 'Session messaging: ~/.session-messaging/config.json is not valid: "projects" has to be a list of folders\n']);
    if (existsSync(cwd.toUpperCase())) {
      await writeFile(config, JSON.stringify({ projects: [dir.toUpperCase()] }));
      assert.match((await cli(me, 'sessions')).stdout, new RegExp(`^~: 2 open sessions\n[^]*${elsewhere.short}`));
    }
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

  test('takes any text, and names the installed command in the message', async (t) => {
    const { dir, cli, codex, claude, app } = await fixture(t);
    const [me, peer] = [await claude(), await codex({ preview: 'Long first prompt. '.repeat(40) })];
    const list = '- first point\n- `second` point';
    assert.match((await cli(me, 'send', peer.short, list, '--ask')).stdout, /^Question /);
    const typed = 'It is "quoted", costs $5, and runs `nothing`.';
    await cli({ ...me, input: `${typed}\n` }, 'send', peer.short, '-');
    assert.deepEqual(app.queued.map(({ text }) => text.split('\n').slice(1, -2).join('\n')), [list, typed]);

    // A permission rule for session-messaging matches the first word, so the full path would not do.
    assert.match(app.queued[0].text, /: \S+\/src\/cli\.mjs reply \S+ 'TEXT'\]$/);
    await symlink(fileURLToPath(new URL('../src/cli.mjs', import.meta.url)), join(dir, 'bin/session-messaging'));
    await cli(me, 'send', peer.short, 'Hello');
    assert.match(app.queued[2].text, /: session-messaging reply \S+ 'TEXT'\]$/);

    const [, title] = /Codex +busy +work +(.+)/.exec((await cli(me, 'sessions')).stdout);
    assert.deepEqual([title.length, title.at(-1)], [120, '…']);
    assert.match((await cli(me, '--version')).stdout, /^\d+\.\d+\.\d+/);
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

    await claude({ messagingSocketPath: undefined });
    assert.match((await cli(sender, 'broadcast', 'Once more')).stderr, /is not listed: it has no inbox/);
  });

  test('queues for a closed Codex thread and explains a closed Claude Code session', async (t) => {
    const { cli, codex, claude, app, queuedOffline } = await fixture(t);
    const sender = await claude();
    const closed = await codex({ closed: true });
    assert.match((await cli(sender, 'send', closed.short, 'For later')).stdout, /queued +Codex .+ \(closed, or open outside the Codex daemon. It reads the message when it is opened again/);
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

  test('names the sessions that worked on a file', async (t) => {
    const { dir, cwd, cli, codex, claude } = await fixture(t);
    gitIn(cwd)('init');
    const file = 'packages/api/src/index.ts';
    const [me, bystander] = [await codex(), await claude()];
    // The same file in another worktree, and a path from a folder closer to it.
    const editor = await claude({ name: 'Router implementation' });
    await editor.write(claudeCall(3, 'Edit', { file_path: join(dir, 'feature', file) }));
    await editor.write(claudeCall(0.2, 'Bash', { command: 'cd packages/api && node --test src/index.ts' }));
    const patcher = await codex({ name: 'Plan the release' });
    await patcher.write(codexCall(5, `text(await tools.apply_patch("*** Begin Patch\\n*** Update File: ${file}\\n@@"))`));
    await patcher.write(codexCall(4.9, `text(await tools.exec_command({cmd:"cat ${file}"}))`));
    const reader = await claude();
    await mkdir(reader.log.replace('.jsonl', '/subagents'), { recursive: true });
    await writeFile(reader.log.replace('.jsonl', '/subagents/agent-1.jsonl'), JSON.stringify(claudeCall(50, 'Read', { file_path: join(cwd, file) })));
    // Other files with a similar path, and messages about this one, are not work on it.
    for (const command of [
      'cd packages/web && cat src/index.ts', `cat ${file}x ${file}.bak old-${file}`, `session-messaging send ${me.short} 'Who owns ${file}?'`, `cli.mjs who ${file}`,
    ]) await bystander.write(claudeCall(0, 'Bash', { command }));
    await bystander.write(claudeCall(0, 'SendMessage', { to: 'x', message: `Who owns ${file}?` }));
    await bystander.write({ type: 'user', message: { content: `Somebody changed ${file}.` } });

    const { stdout } = await cli(me, 'who', file);
    assert.deepEqual(stdout.split('\n').slice(0, 3), [
      `${editor.short}  Claude Code  Router implementation  edited it 3 hours ago, used it 12 minutes ago`,
      `${patcher.short}  Codex        Plan the release       edited it 5 hours ago`,
      `${reader.short}  Claude Code  (no title)             read it 2 days ago`,
    ]);
    assert.match(stdout, new RegExp(`\\nAsk with: \\S+ send ${editor.short} 'TEXT' --ask\\n$`));
    // Agents add a line number, and name a file from the top of the repository in a folder below it.
    await mkdir(join(cwd, 'packages/api/src'), { recursive: true });
    await writeFile(join(cwd, file), '');
    assert.equal((await cli({ ...me, cwd: join(cwd, 'packages') }, 'who', `${file}:42`)).stdout, stdout);
    await mkdir(join(cwd, 'packages/web'), { recursive: true });
    assert.match((await cli(me, 'who', 'packages/web')).stdout, new RegExp(`^${bystander.short}  Claude Code  \\(no title\\)  used it 1 minute ago\\nAsk`));
    assert.match((await cli(me, 'who', '.')).stderr, /~\/work is a whole project\. Name a file or a folder in it/);
    for (const session of await Promise.all(Array.from({ length: 4 }, () => codex()))) await session.write(codexCall(90, `cat ${file}`));
    assert.match((await cli(me, 'who', file)).stdout, /^(?:.+ ago\n){5}2 more sessions did less with it\.\nAsk with: /);
  });

  test('names the session that made a commit', async (t) => {
    const { cwd, cli, codex, claude } = await fixture(t);
    const git = gitIn(cwd);
    git('init');
    await mkdir(join(cwd, 'src'));
    await writeFile(join(cwd, 'src/café.ts'), '');
    git('add', '.');
    git('commit', '--date', hoursAgo(48), '-m', 'Fix "router" tests');
    const [me, user] = [await codex(), await codex()];
    await user.write(codexCall(1, 'text(await tools.exec_command({cmd:"echo router >> src/café.ts"}))'));
    // That command has a word of the message, but does not commit. So the files of the commit are the best hint.
    assert.match((await cli(me, 'who', 'HEAD')).stdout, new RegExp(`^${user.short}  Codex        \\(no title\\)  used its files 1 hour ago\\nAsk`));

    const [author, rebaser] = [await claude(), await claude()];
    await author.write(claudeCall(48, 'Bash', { command: 'git commit -m "Fix \\"router\\" tests"' }));
    await rebaser.write(claudeCall(1, 'Bash', { command: "git commit --amend -m 'Fix \"router\" tests'" }));
    await user.write(codexCall(-1, 'text(await tools.exec_command({cmd:"git commit -m \'Fix \\"router\\" tests again\'"}))'));
    const { stdout } = await cli(me, 'who', git('rev-parse', '--short', 'HEAD').trim());
    assert.deepEqual(stdout.split('\n').slice(0, 2), [
      `${author.short}  Claude Code  (no title)  committed it 2 days ago`, `${rebaser.short}  Claude Code  (no title)  committed it 1 hour ago`,
    ]);
    assert.ok(!stdout.includes(user.short), 'this session committed later');
  });

  test('names the sessions that worked on a topic, or says that there are none', async (t) => {
    const { dir, cwd, cli, codex, claude } = await fixture(t);
    for (const folder of [join(dir, 'other'), join(cwd, 'api'), join(cwd, 'release')]) await mkdir(folder);
    const me = await claude({ name: 'Ask around' });
    const [planner, reviewer] = [await codex(), await claude()];
    const elsewhere = await claude({ folder: join(dir, 'other') });
    await codexReads(planner, '', 'Plan the Released API');
    await reviewer.write({ type: 'user', message: { content: 'The api has a prerelease' } });
    await cli(planner, 'send', reviewer.short, 'Who plans the API release?');
    await reviewer.write({ type: 'user', message: { content: reviewer.received[0] } });
    await elsewhere.write({ type: 'user', message: { content: 'Release the API' } });
    assert.match((await cli(me, 'who', 'api', 'release')).stdout, new RegExp(`^${planner.short}  Codex        \\(no title\\)  mentioned it 1 minute ago\\nAsk with`));
    assert.match((await cli(me, 'who', 'api release', '--all')).stdout, new RegExp(`(^|\\n)${elsewhere.short}  Claude Code  \\(no title\\)  mentioned it`));

    await planner.write({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'This is https://example.com/issues/42.' }] } });
    assert.match((await cli(me, 'who', 'https://example.com/issues/42')).stdout, new RegExp(`^${planner.short}  .+  mentioned it`));

    await writeFile(join(cwd, 'notes.md'), '');
    const nobody = await cli(me, 'who', 'notes.md');
    assert.deepEqual(nobody, { code: 0, stderr: '', stdout: 'No open session in ~/work worked on notes.md.\n1 open session in other projects. Add --all to search them too.\n' });
    await me.write(claudeCall(0, 'Write', { file_path: join(cwd, 'notes.md'), content: '' }));
    assert.match((await cli(me, 'who', 'notes.md')).stdout, new RegExp(`^${me.short}  Claude Code  Ask around \\(this session\\)  edited it 1 minute ago\\nNo other open session in ~/work worked on notes\\.md\\.\\n`));
    assert.match((await cli(me, 'who', ' ')).stderr, /Use who PATH, who COMMIT, or who WORDS/);
  });

  test('adds the Codex sessions to the session list of Claude Code', async (t) => {
    const { dir, cli, codex, claude } = await fixture(t);
    await mkdir(join(dir, 'other'));
    const me = await claude();
    const list = async () => {
      const { stdout } = await cli({ input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'ListAgents', session_id: me.id }) }, 'hooks', 'run');
      const { hookEventName, additionalContext } = JSON.parse(stdout).hookSpecificOutput;
      assert.equal(hookEventName, 'PostToolUse');
      return additionalContext;
    };
    await codex({ folder: join(dir, 'other') });
    await codex({ source: 'exec' });
    assert.match(await list(), /^To find out which session worked on a file, .+ run: \S+ who PATH, .+$/);
    const peer = await codex({ name: 'Plan the release' });
    assert.match(await list(), new RegExp(`\\nThis list leaves out 1 open Codex session in this project:\\n  Codex ${peer.short} "Plan the release"\\nTo write to one, run: \\S+ send ID 'TEXT'$`));
  });

  test('keeps a question open until the session answers it', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const [asker, other] = [await codex({ name: 'Plan the release' }), await codex()];
    const me = await claude();
    const hook = async () => (await cli({ input: JSON.stringify({ session_id: me.id, transcript_path: me.log }) }, 'hooks', 'run')).stdout;
    assert.deepEqual([(await cli(me, 'inbox')).stdout, await hook()], ['No open questions for this session.\n', '']);

    const id = idIn((await cli(asker, 'send', '--ask', me.short, 'Who owns `router.ts`?\nI need to rename it.')).stdout);
    await cli(asker, 'send', me.short, 'This one needs no answer.');
    // A session can read its own question next to one that was addressed to another session.
    await cli(me, 'send', '--ask', other.short, 'Can you take this over?');
    const foreign = me.received[0].replaceAll(id, `${asker.short}-0zzzzz`).replace(`to ${me.short}:`, `to ${other.short}:`);
    await me.write({ type: 'user', content: `${me.received[0]}\n\n${foreign}` });
    me.inbound = 'hold';
    await cli(asker, 'send', '--ask', me.short, 'The user has not approved this one.');

    const listed = (await cli(me, 'inbox')).stdout;
    assert.match(listed, new RegExp(`^Questions .+:\n\nQuestion ${id} from Codex "Plan the release" in work, 1 minute ago:\nWho owns \`router.ts\`\\?\nI need to rename it.\n.+ Answer with: \\S+ reply ${id} 'TEXT'\n$`));
    assert.equal(await hook(), listed.trimEnd());

    const failed = await cli({ ...me, env: { ...me.env, CODEX_THREAD_ID: asker.id } }, 'reply', id, 'Two clients');
    assert.equal(failed.code, 1);
    assert.equal((await cli(me, 'inbox')).stdout, listed);
    await cli(me, 'reply', id, 'I do.');
    assert.deepEqual([(await cli(me, 'inbox')).stdout, await hook()], ['No open questions for this session.\n', '']);
  });

  test('lets old questions go, and a broadcast question sooner', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const [asker, me] = [await codex(), await claude()];
    const ask = async (days, ...args) => {
      const { stdout } = await cli(asker, ...args);
      await writeFile(me.log, `${JSON.stringify({ timestamp: new Date(Date.now() - days * 86_400_000).toISOString(), content: me.received.at(-1) })}\n`);
      return { id: idIn(stdout), inbox: (await cli(me, 'inbox')).stdout };
    };
    const recent = await ask(6, 'send', '--ask', me.short, 'Direct');
    assert.match(recent.inbox, new RegExp(`Question ${recent.id} .+, 6 days ago:`));
    assert.match((await ask(8, 'send', '--ask', me.short, 'Direct')).inbox, /^No open questions/);
    assert.match((await ask(0.5, 'broadcast', '--ask', 'Anyone?')).inbox, /, 12 hours ago:\nAnyone\?\n.+ If you know the answer: /);
    assert.match((await ask(2, 'broadcast', '--ask', 'Anyone?')).inbox, /^No open questions/);
  });

  test('the hook stays silent when it cannot read a log', async (t) => {
    const { cli } = await fixture(t);
    for (const input of ['', '{}', JSON.stringify({ session_id: 'x', transcript_path: '/nowhere' })]) {
      assert.deepEqual(await cli({ input }, 'hooks', 'run'), { code: 0, stdout: '', stderr: '' });
    }
    // One client can start the other, and then the shell has the environment of both.
    assert.equal((await cli({ input: '{}', env: { CODEX_THREAD_ID: 'a', CLAUDE_CODE_SESSION_ID: 'b' } }, 'hooks', 'run')).code, 0);
  });

  test('installs and removes its hook without touching other settings', async (t) => {
    const { app, dir, cli } = await fixture(t);
    const claudeSettings = join(dir, '.claude/settings.json');
    const dotfile = join(dir, 'dotfiles.json');
    const other = { type: 'command', command: 'echo hi' };
    const original = `${JSON.stringify({ model: 'opus', hooks: { SessionStart: [{ hooks: [other] }], Stop: [{ hooks: [other] }] }, z: 1 }, null, 2)}\n`;
    await writeFile(dotfile, original);
    await chmod(dotfile, 0o600);
    await symlink(dotfile, claudeSettings);

    const { stdout } = await cli(undefined, 'hooks', 'install');
    assert.match(stdout, /^Claude Code: installed in ~\/\.claude\/settings\.json\. .+\nCodex: installed in ~\/\.codex\/hooks\.json\. Codex asks you to review it/);
    const settings = JSON.parse(await readFile(claudeSettings, 'utf8'));
    const [first, { matcher, hooks: [{ command }] }] = settings.hooks.SessionStart;
    assert.deepEqual([first, matcher, Object.keys(settings)], [{ hooks: [other] }, 'resume|compact', ['model', 'hooks', 'z']]);
    assert.deepEqual(settings.hooks.PostToolUse, [{ matcher: 'ListAgents', hooks: [{ type: 'command', command, timeout: 10 }] }]);
    assert.ok((await lstat(claudeSettings)).isSymbolicLink());
    assert.equal((await stat(dotfile)).mode & 0o777, 0o600);
    assert.equal(execFileSync('sh', ['-c', command], { input: '{}', encoding: 'utf8' }), '');
    // npm cannot remove the hook together with the package, so it has to end quietly without it.
    const orphan = command.replaceAll('/src/cli.mjs', '/uninstalled/cli.mjs');
    assert.equal(execFileSync('sh', ['-c', `${orphan} 2>&1`], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' }), '');
    assert.equal(JSON.parse(await readFile(join(dir, '.codex/hooks.json'), 'utf8')).hooks.SessionStart[0].hooks[0].command, command);
    assert.match((await cli(undefined, 'hooks', 'install')).stdout, /already installed.+\n.+already installed/);
    for (const [trustStatus, status] of [['untrusted', /waits for you to review it\. Start codex/], ['modified', /has changed since you approved it\. Start codex/], ['trusted', /^installed$/]]) {
      app.hooks = [{ command: 'echo hi', trustStatus: 'trusted' }, { command, trustStatus }];
      const { clients } = JSON.parse((await cli(undefined, 'doctor')).stdout);
      assert.equal(clients.claude.hook, 'installed');
      assert.match(clients.codex.hook, status);
    }

    // Version 0.3 used only the first event.
    const { PostToolUse, ...before } = settings.hooks;
    await writeFile(dotfile, JSON.stringify({ ...settings, hooks: before }));
    assert.match((await cli(undefined, 'doctor')).stdout, /"hook": "installed by an older version\. Run hooks install again\."/);
    assert.match((await cli(undefined, 'hooks', 'install')).stdout, /^Claude Code: installed in .+\nCodex: already installed/);
    assert.deepEqual(JSON.parse(await readFile(dotfile, 'utf8')), settings);

    await cli(undefined, 'hooks', 'remove');
    assert.equal(await readFile(claudeSettings, 'utf8'), original);
    assert.equal(await readFile(join(dir, '.codex/hooks.json'), 'utf8'), '{}\n');
    await writeFile(dotfile, '{ broken');
    await writeFile(join(dir, '.codex/hooks.json'), '{}');
    assert.match((await cli(undefined, 'hooks', 'install')).stderr, /is not valid JSON: /);
    assert.match(JSON.parse((await cli(undefined, 'doctor')).stdout).clients.claude.hook, /is not valid JSON/);
    assert.deepEqual([await readFile(dotfile, 'utf8'), await readFile(join(dir, '.codex/hooks.json'), 'utf8')], ['{ broken', '{}']);
  });

  test('stops a chain of replies at its limit', async (t) => {
    const { cli, codex, claude } = await fixture(t);
    const [a, b] = [await claude(), await codex()];
    const last = await cli(a, 'reply', `${b.short}-7abcde`, 'The eighth reply');
    assert.match(last.stdout, new RegExp(`^Reply ${a.short}-8`));
    assert.match((await cli(b, 'reply', idIn(last.stdout), 'One more')).stderr, /has reached 8 replies. Use send for a new topic/);
  });

  test('shares a title that a session gives itself', async (t) => {
    const { dir, cli, codex, claude } = await fixture(t);
    const me = await codex({ name: 'Name from Codex' });
    const peer = await claude();
    assert.match((await cli(me, 'title', 'x'.repeat(200))).stdout, /^Title set: x{119}… \(cut to 120 characters\)\n$/);
    await cli(me, 'title', 'Reviewing the', 'pagination API');
    assert.match((await cli(peer, 'sessions')).stdout, /Codex .+ Reviewing the pagination API\n/);
    await cli(me, 'title', '--clear');
    assert.match((await cli(peer, 'sessions')).stdout, /Codex .+ Name from Codex\n/);
    if (process.getuid() === 0) return; // Permissions do not stop the root user.
    await chmod(join(dir, '.session-messaging/titles'), 0o500);
    assert.match((await cli(me, 'title', 'Read-only')).stderr, /Access to ~\/\.session-messaging\/titles\/\S+ was denied. If this shell has a sandbox, run the command outside it/);
    await chmod(join(dir, '.session-messaging/titles'), 0o700);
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
    await codex({ ephemeral: true });
    const healthy = JSON.parse((await cli(me, 'doctor')).stdout);
    assert.deepEqual([healthy.ok, healthy.session.status, healthy.clients.codex.openSessions], [true, 'ready', 1]);
    await claude({ messagingSocketPath: undefined });
    const { code, stdout } = await cli(me, 'doctor');
    assert.equal(code, 1);
    assert.match(JSON.parse(stdout).notes[0], /version 2\.0\.0\) is not listed: it has no inbox. Messages need Claude Code 2\.1\.248 or newer/);
  });

  test('treats a stopped Codex daemon as normal', async (t) => {
    const { cli, claude, codex, app } = await fixture(t);
    const [me, thread] = [await claude(), await codex()];
    app.stop();
    const { stdout, stderr } = await cli(me, 'sessions');
    assert.match(stdout, /^~\/work: 1 open session\n/);
    assert.equal(stderr, 'No Codex sessions are listed: the Codex daemon is not running. Codex 0.157 or newer starts it with the first session.\n');
    const { ok, clients } = JSON.parse((await cli(me, 'doctor')).stdout);
    assert.deepEqual([ok, clients.codex.daemon], [true, 'not running']);
    // A Codex session outside the daemon cannot be found, so there it is a problem.
    const outside = JSON.parse((await cli(thread, 'doctor')).stdout);
    assert.deepEqual([outside.ok, outside.session.status], [false, 'unlisted']);
    assert.match(outside.session.detail, /other sessions cannot find it\. No Codex sessions are listed/);
  });

  // On macOS a sandbox refuses the question whether a process runs. On Linux it hides the process.
  for (const answer of ['EPERM', 'ESRCH']) test(`explains what a sandbox blocks (${answer})`, async (t) => {
    const { dir, cli, codex, claude, app } = await fixture(t);
    const [me, peer] = [await codex(), await claude()];
    app.stop();
    const sandbox = join(dir, 'sandbox.mjs');
    await writeFile(sandbox, `
      import { syncBuiltinESMExports } from 'node:module';
      import net from 'node:net';
      import os from 'node:os';
      const fail = (code) => () => { throw Object.assign(new Error('blocked'), { code }); };
      Object.assign(os, { uptime: fail('EPERM') });
      Object.assign(process, { kill: fail('${answer}') });
      Object.assign(net, { createConnection(path) {
        const socket = new net.Socket();
        process.nextTick(() => socket.destroy(Object.assign(new Error(\`connect EPERM \${path}\`), { code: 'EPERM' })));
        return socket;
      } });
      syncBuiltinESMExports();
    `);
    const sandboxed = { ...me, env: { ...me.env, NODE_OPTIONS: `--import=${sandbox}`, CODEX_OS_ERROR: '1' } };
    const listed = await cli(sandboxed, 'sessions');
    assert.match(listed.stdout, new RegExp(`${peer.short}  Claude Code  busy`));
    assert.equal(listed.stderr, 'Codex sessions are not listed: the sandbox of this shell blocks the connection. Run the command outside the sandbox.\n');
    assert.equal(JSON.parse((await cli(sandboxed, 'doctor')).stdout).clients.codex.daemon, undefined);
    for (const recipient of [peer, await codex()]) {
      const { code, stderr } = await cli(sandboxed, 'send', recipient.short, 'Hello');
      assert.equal(code, 1);
      assert.match(stderr, /^Session messaging: Not sent\.\n  failed .+ \(the sandbox of this shell blocked the connection. Run the command outside the sandbox\)\n$/);
    }
  });

  test('ends quietly when a reader closes its output early', () => {
    const entry = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
    const { stderr } = spawnSync('sh', ['-c', '{ "$0" "$1" --help; echo "exit $?" >&2; } | true', process.execPath, entry], { encoding: 'utf8' });
    assert.equal(stderr, 'exit 0\n');
  });

  test('finds a line wherever it falls in a large log', async (t) => {
    const { dir } = await fixture(t);
    const path = join(dir, 'large.jsonl');
    const chunk = 8 << 20;
    const target = `${'a'.repeat(100_000)} MARKER ${'b'.repeat(100_000)}`;
    // The marker crosses the end of the first chunk.
    const before = 'x'.repeat(chunk - 100_000 - 4);
    await writeFile(path, `${before}\n${target}\n${'y'.repeat(1_000)}\nlast OTHER line`);
    assert.deepEqual([...matchingLines(path, ['MARKER', 'OTHER'])], [target, 'last OTHER line']);
    assert.deepEqual([...matchingLines(path, ['MARKER'], chunk + 200_000)], []);
  });

  test('searches a log while its client adds to it', async (t) => {
    const { dir } = await fixture(t);
    const path = join(dir, 'growing.jsonl');
    const first = `MARKER ${'x'.repeat(1_000)}`;
    await writeFile(path, `${first}\n`);
    const lines = matchingLines(path, ['MARKER']);
    assert.equal(lines.next().value, first);
    await appendFile(path, 'other\nMARKER\n');
    assert.deepEqual([...lines], []);
    assert.deepEqual([...matchingLines(path, ['MARKER'])], [first, 'MARKER']);
  });
});

async function codexReads(session, _, text) {
  await session.write({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
}
