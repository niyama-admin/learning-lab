import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const evalRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const toolchainRoot = join(evalRoot, 'toolchain');

/** The environment every command in the eval runs in: the pinned toolchain first, Go and Node offline. A task may override a variable (`env`), as a real repository that must not have its go.mod rewritten sets GOFLAGS=-mod=readonly. */
export function toolEnvironment(extra = {}) {
  // A child `node --test` that inherits NODE_TEST_CONTEXT from a parent test runner emits serialized output instead of TAP, which
  // the grader could not read; the eval's commands run as if started from a plain shell.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('NODE_TEST')));
  return { ...inherited, PATH: `${join(toolchainRoot, 'bin')}:${process.env.PATH}`, GOTOOLCHAIN: 'local', GOPROXY: 'off', GOFLAGS: '-mod=mod', GOSUMDB: 'off',
    CGO_ENABLED: '0', NO_COLOR: '1', TF_IN_AUTOMATION: '1', TF_INPUT: '0', CHECKPOINT_DISABLE: '1', ...extra };
}

export function git(project, ...args) {
  return execFileSync('git', ['-C', project, ...args], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

/**
 * A scratch workspace laid out as the agent tools expect (`<root>/project`), seeded from a task's base and committed so a diff is
 * everything the agent changed. Dependencies are the shared pinned toolchain, linked in, never installed per run.
 */
export function prepareWorkspace({ suiteDir, task, baseRoot = join(tmpdir(), 'acp-local-coder-eval') }) {
  mkdirSync(baseRoot, { recursive: true });
  const root = mkdtempSync(join(baseRoot, `${task.id}-`));
  const project = join(root, 'project');
  const source = task.source ?? { type: 'fixture', base: 'base' };
  if (source.type === 'fixture') cpSync(join(suiteDir, 'tasks', task.id, source.base), project, { recursive: true });
  else if (source.type === 'repository') {
    // Any onboarded repository: a revision of a local mirror (the same mirrors the runner uses), optionally one sub-directory of it.
    mkdirSync(project, { recursive: true });
    // `paths` takes several directories of the repository as they are laid out in it; `subdir` takes one and makes it the root.
    const wanted = source.paths ?? (source.subdir ? [source.subdir] : []);
    const archive = execFileSync('git', ['-C', source.mirror, 'archive', source.baseSha, ...(wanted.length ? ['--', ...wanted] : [])], { maxBuffer: 512 * 1024 * 1024 });
    execFileSync('tar', ['-x', '-C', project, ...(source.subdir && !source.paths ? ['--strip-components', String(source.subdir.split('/').length)] : [])], { input: archive });
  } else throw new Error(`unknown task source ${JSON.stringify(source.type)}`);
  const modules = join(toolchainRoot, 'node_modules');
  if (existsSync(modules) && ['typescript', 'javascript'].includes(task.language)) symlinkSync(modules, join(project, 'node_modules'));
  git(project, 'init', '-q');
  git(project, 'config', 'user.email', 'eval@invalid');
  git(project, 'config', 'user.name', 'eval');
  git(project, 'add', '-A');
  git(project, 'commit', '-q', '-m', 'base');
  return { root, project, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Files overlaid onto a workspace: a reference solution, a stub, or the hidden tests. */
export function overlay(project, directory) {
  if (existsSync(directory)) cpSync(directory, project, { recursive: true });
}

/** What the agent changed: paths, the added lines per path and the number of changed lines, new files included. */
export function readChanges(project) {
  git(project, 'add', '--intent-to-add', '--all');
  const changedPaths = git(project, 'diff', '--name-only').split('\n').filter(Boolean).sort();
  const patch = git(project, 'diff', '-U0');
  const addedByPath = {};
  let current = null;
  let changedLines = 0;
  for (const line of patch.split('\n')) {
    const header = /^\+\+\+ b\/(.+)$/.exec(line);
    if (header) { current = header[1]; addedByPath[current] = []; continue; }
    if (line.startsWith('---') || line.startsWith('diff ') || line.startsWith('@@') || line.startsWith('index ')) continue;
    if (current && line.startsWith('+')) { addedByPath[current].push(line.slice(1)); changedLines += 1; } else if (current && line.startsWith('-')) changedLines += 1;
  }
  return { changedPaths, addedByPath, changedLines, patch: git(project, 'diff') };
}
