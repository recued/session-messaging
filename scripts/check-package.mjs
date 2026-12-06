import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import manifest from '../package.json' with { type: 'json' };

const run = promisify(execFile);
const { values } = parseArgs({ options: { native: { type: 'boolean' }, output: { type: 'string' } } });
const project = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp('/tmp/sm-package-');
const prefix = join(temp, 'install');
const socket = join(temp, 'bridge.sock');
const localEnv = { PATH: process.env.PATH };
let broker;

try {
  const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', temp], { cwd: project });
  const [artifact] = JSON.parse(stdout);
  const tarball = join(temp, artifact.filename);
  const files = new Set(artifact.files.map(({ path }) => path));
  for (const path of [
    'LICENSE', 'README.md', 'CHANGELOG.md', 'SECURITY.md', 'docs/usage.md',
    '.claude-plugin/plugin.json', '.mcp.json', 'hooks/hooks.json', manifest.bin['session-messaging'],
  ]) assert.ok(files.has(path), `Package is missing ${path}`);

  await run('npm', ['install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: temp });
  const installed = join(prefix, 'lib/node_modules', manifest.name);
  const cli = join(prefix, 'bin/session-messaging');
  const pluginPath = join(installed, '.claude-plugin/plugin.json');
  assert.equal(JSON.parse(await readFile(pluginPath, 'utf8')).version, manifest.version);
  const requireInstalled = createRequire(join(installed, manifest.bin['session-messaging']));
  assert.equal(requireInstalled('ws/package.json').version, manifest.dependencies.ws);
  const help = await run(cli, ['--help'], { cwd: temp, env: localEnv, timeout: 5_000 });
  assert.match(help.stdout, /session-messaging doctor/);

  broker = spawn(cli, ['serve', '--socket', socket], { cwd: temp, env: localEnv, stdio: ['ignore', 'pipe', 'inherit'] });
  const started = await Promise.race([
    once(broker.stdout, 'data').then(([data]) => data.toString().includes('listening')),
    once(broker, 'exit').then(() => false),
    delay(5_000, false, { ref: false }),
  ]);
  assert.ok(started, 'The installed broker failed to start');
  const { stdout: report } = await run(cli, ['doctor', '--workspace', 'package-check', '--socket', socket], {
    cwd: temp, env: localEnv, timeout: 8_000,
  });
  assert.equal(JSON.parse(report).broker.version, manifest.version);

  if (values.native) {
    const config = join(temp, 'claude');
    await mkdir(config);
    const { stdout: validation } = await run('claude', ['plugin', 'validate', '--strict', '--json', installed], {
      cwd: temp, env: { ...localEnv, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }, timeout: 15_000,
    });
    const plugin = JSON.parse(validation);
    assert.equal(plugin.success, true);
    assert.ok(plugin.provides.hooks.some(({ event }) => event === 'Stop'));
    assert.equal(plugin.provides.mcpServers[0].name, 'session_messaging');
    const native = await run(process.execPath, [
      fileURLToPath(new URL('./native-smoke.mjs', import.meta.url)), cli, socket,
    ], { cwd: temp, env: localEnv, timeout: 115_000 });
    process.stdout.write(native.stdout);
  }

  if (values.output) await copyFile(tarball, resolve(values.output));
  console.log(`Verified ${basename(tarball)} from a clean install (${artifact.integrity})`);
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  throw error;
} finally {
  if (broker && broker.exitCode === null && broker.signalCode === null) {
    const closed = once(broker, 'close');
    broker.kill('SIGTERM');
    await Promise.race([closed, delay(2_000, undefined, { ref: false })]);
    if (broker.exitCode === null && broker.signalCode === null) broker.kill('SIGKILL');
  }
  await rm(temp, { recursive: true, force: true });
}
