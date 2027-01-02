#!/usr/bin/env node
// Builds a local-coder eval suite from stories already merged in a repository. The suite holds that repository's code, so it is
// generated on this machine (and git-ignored); only the stories and this script are kept here.
//   node evals/replay/make-suite.mjs --mirror /path/to/niyama-agents [--stories evals/replay/niyama-agents.stories.json]
//   node evals/local-coder/validate-suite.mjs --suite niyama-replay
//   node evals/local-coder/run-eval.mjs --suite niyama-replay --models qwen3.6:35b-ctx256k --skip-protocol
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { mirror: { type: 'string' }, stories: { type: 'string', default: join(here, 'niyama-agents.stories.json') }, name: { type: 'string', default: 'niyama-replay' }, 'skip-bad': { type: 'boolean' } } });
if (!values.mirror) { console.error('--mirror is required (a local clone of the repository)'); process.exit(2); }
const mirror = resolve(values.mirror);
const { repository, module, stories, previouslyUnsound = {}, archivePaths = [module, 'schema'], defaultBranch = 'origin/main' } = JSON.parse(readFileSync(values.stories, 'utf8'));
// A module at the repository root is written '.'; its paths then carry no directory prefix.
const prefix = module === '.' ? '' : `${module}/`;
const suiteDir = join(here, '..', 'local-coder', 'suites', values.name);
const git = (...args) => execFileSync('git', ['-C', mirror, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const write = (path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
const isTest = (path) => path.endsWith('_test.go');
const relative = (path) => `./${posix.dirname(path.slice(prefix.length))}`.replace(/^\.\/\.$/, '.');

/** The merge commit of a pull request on the default branch. */
function mergeOf(number) {
  const found = git('log', defaultBranch, '--first-parent', '--merges', '--format=%H %s').split('\n').find((line) => new RegExp(`pull request #${number} `).test(line));
  if (!found) throw new Error(`no merge commit for #${number}`);
  return found.split(' ')[0];
}

/** Top-level test outcomes of some packages in a checkout of the module. */
function testOutcomes(tree, packages) {
  const run = spawnSync('go', ['test', '-json', '-count=1', ...packages], { cwd: join(tree, module === '.' ? '' : module), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000, env: { ...process.env, CGO_ENABLED: '0' } });
  const outcomes = new Map();
  for (const line of run.stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.Test && !event.Test.includes('/') && ['pass', 'fail'].includes(event.Action)) outcomes.set(event.Test, event.Action);
  }
  return outcomes;
}

function checkout(sha) {
  const tree = mkdtempSync(join(tmpdir(), 'acp-replay-'));
  execFileSync('tar', ['-x', '-C', tree], { input: execFileSync('git', ['-C', mirror, 'archive', sha, '--', ...archivePaths], { maxBuffer: 512 * 1024 * 1024 }) });
  return tree;
}

rmSync(suiteDir, { recursive: true, force: true });
const built = [];
for (const story of stories) {
  // A story is a pull request merged on the default branch, or one commit (the repository has no pull requests).
  const merge = story.commit ? git('rev-parse', story.commit).trim() : mergeOf(story.pr);
  const base = git('rev-parse', `${merge}^1`).trim();
  const changed = git('diff', '--name-only', base, merge).split('\n').filter((path) => path.startsWith(prefix) && path.endsWith('.go'));
  const sources = changed.filter((path) => !isTest(path));
  const tests = changed.filter(isTest);
  const testPackages = [...new Set(tests.map(relative))];
  const packages = [...new Set(changed.map(relative))];

  // The tests that tell the change apart: they pass with it and do not pass without it.
  const after = checkout(merge);
  const before = checkout(base);
  let discriminating;
  try {
    for (const path of tests) write(join(before, path), git('show', `${merge}:${path}`));
    const withChange = testOutcomes(after, testPackages);
    const withoutChange = testOutcomes(before, testPackages);
    discriminating = [...withChange].filter(([name, action]) => action === 'pass' && withoutChange.get(name) !== 'pass').map(([name]) => name).sort();
  } finally {
    rmSync(after, { recursive: true, force: true });
    rmSync(before, { recursive: true, force: true });
  }
  if (!discriminating.length) {
    if (values['skip-bad']) { console.log(`${story.id.padEnd(20)} SKIPPED: no test tells the change apart`); continue; }
    throw new Error(`${story.id}: no test tells the change apart`);
  }

  const directory = join(suiteDir, 'tasks', story.id);
  // A test that pins how the merged change happened to be written (not what it does) is left out of grading, by name, with the reason in the story.
  const without = (source) => (story.dropTests ?? []).reduce((text, name) => text.replace(new RegExp(`^func ${name}\\(t \\*testing\\.T\\) \\{[\\s\\S]*?^\\}\n`, 'm'), ''), source);
  discriminating = discriminating.filter((name) => !(story.dropTests ?? []).includes(name));
  // An assertion that asks for more exact words than the brief gives is loosened, the same way, with the reason in the story.
  const loosened = (source) => (story.relax ?? []).reduce((text, { from, to }) => text.replaceAll(from, to), source);
  for (const path of tests) write(join(directory, 'hidden', path), loosened(without(git('show', `${merge}:${path}`))));
  for (const path of changed) write(join(directory, 'reference', path), git('show', `${merge}:${path}`));
  const changedLines = git('diff', '--numstat', base, merge, '--', ...sources).split('\n').filter(Boolean).reduce((sum, line) => sum + Number(line.split('\t')[0]) + Number(line.split('\t')[1]), 0);
  // The tool policy refuses '.', so a module at the repository root is read through its top-level entries.
  const readable = (sha) => archivePaths.flatMap((path) => (path === '.' ? git('ls-tree', sha).split('\n').filter(Boolean).map((line) => { const [meta, name] = line.split('\t'); return meta.includes(' tree ') ? `${name}/` : name; }) : [`${path}/`]));
  const go = (id, args, timeoutSeconds = 600) => ({ id, executable: 'go', arguments: args, workingDirectory: module, timeoutSeconds });
  // A test file the coder added could redeclare a name the grading tests use, so new ones are removed before they run.
  const hiddenNames = tests.map((path) => posix.basename(path));
  const removeAdded = { id: 'remove-added-tests', executable: 'sh', workingDirectory: '.', parse: 'exit',
    arguments: ['-c', `git diff --name-only --diff-filter=A -- '*_test.go' | grep -vxF ${tests.map((path) => `-e '${path}'`).join(' ')} | while read -r file; do rm -f "$file"; done; exit 0`] };
  write(join(directory, 'task.json'), `${JSON.stringify({
    id: story.id, family: 'backend-go', language: 'go', title: story.title,
    source: { type: 'repository', mirror, baseSha: base, paths: archivePaths },
    env: { GOFLAGS: '-mod=readonly' },
    brief: story.brief, acceptanceCriteria: [...story.criteria, 'Tests cover the new behaviour.'],
    ownedPaths: [...sources, ...tests], readPaths: readable(base), requireTest: true, maxTurns: 120, timeLimitSeconds: 3600,
    validation: [go('go-build', ['build', ...packages]), go('go-test', ['test', '-count=1', ...packages]), { id: 'diff-check', executable: 'git', arguments: ['diff', '--check'], workingDirectory: '.', timeoutSeconds: 60 }],
    hidden: { overlay: 'hidden', expectedTests: discriminating.length, commands: [
      removeAdded,
      { ...go('hidden-tests', ['test', '-json', '-count=1', '-run', `^(${discriminating.join('|')})$`, ...testPackages]), parse: 'go-json' },
      { ...go('regression', ['test', '-count=1', ...packages]), parse: 'exit' },
    ] },
    diff: { maxChangedLines: (changedLines * 3) + 150 },
    origin: { pr: story.pr ?? null, commit: story.commit ?? null, merge, changedLines, sources, hiddenFiles: hiddenNames },
  }, null, 2)}\n`);
  built.push(story.id);
  console.log(`${story.id.padEnd(20)} ${story.commit ? story.commit.slice(0, 9) : `#${story.pr}`} base ${base.slice(0, 8)} sources ${sources.length} discriminating tests ${discriminating.length}`);
}
write(join(suiteDir, 'suite.json'), `${JSON.stringify({
  name: values.name, title: `Merged stories of ${repository}, replayed`, repository, previouslyUnsound, description: 'Generated by evals/replay/make-suite.mjs; holds repository code, so commit it only to a private repository.',
  version: 1, families: { 'backend-go': 'Go service in the real repository' }, tasks: built,
  policy: "Follow the repository's existing conventions and keep the change as small as the task allows. Write real, working code. Add tests where the task asks for them.",
  defaults: { repeats: 3, protocolRepeats: 10, maxTurns: 120 }, protocol: '../generic/protocol/cases.json', gate: { minimumPassRate: 0.9, maximumServerErrorRate: 0.02 }, graded: true,
}, null, 2)}\n`);
