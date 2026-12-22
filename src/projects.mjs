import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const settingsHome = () => join(homedir(), '.session-messaging');

function inside(folder, path) {
  const route = relative(folder, path);
  return route !== '..' && !route.startsWith('../') && !isAbsolute(route);
}

function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function displayPath(path) {
  return inside(homedir(), path) ? join('~', relative(homedir(), path)) : path;
}

function configuredFolders() {
  const path = join(settingsHome(), 'config.json');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  try {
    return (JSON.parse(text).projects ?? []).map((folder) => real(folder.replace(/^~(?=\/|$)/, homedir())));
  } catch (error) {
    throw new Error(`${path} is not valid: ${error.message}`);
  }
}

async function repositoryOf(folder) {
  try {
    const { stdout } = await run('git', ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 2_000 });
    const directory = real(stdout.trim());
    return basename(directory) === '.git' ? dirname(directory) : directory;
  } catch {
    return folder;
  }
}

// A project is a folder named in config.json, else a Git repository with its linked worktrees,
// else the working directory itself.
export function projectFinder() {
  const folders = configuredFolders();
  const repositories = new Map();
  return async (path) => {
    const cwd = real(path);
    if (!repositories.has(cwd)) repositories.set(cwd, repositoryOf(cwd));
    const repository = await repositories.get(cwd);
    const project = folders.find((folder) => inside(folder, cwd) || inside(folder, repository)) ?? repository;
    return { project, folder: inside(project, cwd) ? join(basename(project), relative(project, cwd)) : displayPath(cwd) };
  };
}
