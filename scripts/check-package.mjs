import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import manifest from '../package.json' with { type: 'json' };

const run = promisify(execFile);
const { values } = parseArgs({ options: { native: { type: 'boolean' }, output: { type: 'string' } } });
const project = fileURLToPath(new URL('../', import.meta.url));
const temp = await mkdtemp('/tmp/sm-package-');
const prefix = join(temp, 'install');
const localEnv = { PATH: process.env.PATH, HOME: temp };

try {
  const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', temp], { cwd: project });
  const [artifact] = JSON.parse(stdout);
  const tarball = join(temp, artifact.filename);
  const files = new Set(artifact.files.map(({ path }) => path));
  for (const path of ['LICENSE', 'README.md', 'CHANGELOG.md', 'SECURITY.md', 'docs/usage.md', manifest.bin['session-messaging']]) {
    assert.ok(files.has(path), `Package is missing ${path}`);
  }

  await run('npm', ['install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: temp });
  const installed = join(prefix, 'lib/node_modules', manifest.name);
  const cli = join(prefix, 'bin/session-messaging');
  const requireInstalled = createRequire(join(installed, manifest.bin['session-messaging']));
  assert.equal(requireInstalled('ws/package.json').version, manifest.dependencies.ws);
  const help = await run(cli, ['--help'], { cwd: temp, env: localEnv, timeout: 5_000 });
  assert.match(help.stdout, /session-messaging doctor/);
  // A home folder without either client's files is a valid setup with no open sessions.
  const empty = await run(cli, ['sessions', '--json'], { cwd: temp, env: localEnv, timeout: 8_000 });
  assert.deepEqual(JSON.parse(empty.stdout), []);

  if (values.native) {
    const native = await run(process.execPath, [fileURLToPath(new URL('./native-smoke.mjs', import.meta.url)), cli], {
      cwd: temp, env: localEnv, timeout: 115_000,
    });
    process.stdout.write(native.stdout);
  }

  if (values.output) await copyFile(tarball, resolve(values.output));
  console.log(`Verified ${basename(tarball)} from a clean install (${artifact.integrity})`);
} catch (error) {
  if (error.stdout) process.stderr.write(error.stdout);
  if (error.stderr) process.stderr.write(error.stderr);
  throw error;
} finally {
  await rm(temp, { recursive: true, force: true });
}
