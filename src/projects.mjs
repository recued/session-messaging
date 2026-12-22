import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const settingsHome = () => join(homedir(), '.session-messaging');

export function inside(folder, path) {
  const route = relative(folder, path);
  return route !== '..' && !route.startsWith('../') && !isAbsolute(route);
}

export function real(path) {
  try {
    return realpathSync.native(path); // On macOS, a folder can be typed in another case than it has.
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
    const { projects = [] } = JSON.parse(text);
    if (!Array.isArray(projects) || !projects.every((folder) => typeof folder === 'string')) throw new Error('"projects" has to be a list of folders');
    return projects.map((folder) => real(folder.replace(/^~(?=\/|$)/, homedir())));
  } catch (error) {
    throw new Error(`${displayPath(path)} is not valid: ${error.message}`);
  }
}

export async function git(folder, ...args) {
  // Git sets GIT_DIR for the commands it runs, such as hooks. It would name one repository for every folder.
  const { GIT_DIR, GIT_COMMON_DIR, GIT_WORK_TREE, ...env } = process.env;
  const { stdout } = await run('git', ['-C', folder, ...args], { env, timeout: 5_000, maxBuffer: 16 << 20 });
  return stdout.trim();
}

async function repositoryOf(folder) {
  try {
    const directory = real(await git(folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'));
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
