#!/usr/bin/env node
// A replayed story is fair only if an implementer who has not seen the merged change can pass its tests. The commonest way it is not:
// a hidden test calls something the change introduced under a name the story never says (room-scope did, and every other name failed to
// compile). This lists, per story, the names that are new in the merged change, used by its hidden tests and absent from the brief.
//   node evals/replay/check-fairness.mjs [--suite niyama-replay] [--tasks id,id]
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

const declarations = [
  /^func (?:\([^)]*\) )?(\w+)/gm,
  /^type (\w+)/gm,
  /^\t(\w+)(?:\s+[\w.*[\]]+)?\s*=\s/gm,
  /^(?:const|var) (\w+)/gm,
  /^\t(\w+)\s+[\w.*[\]{}]+\s+`json:/gm,
  /json:"(\w+)/g,
  /^\t(\w+)\([^)]*\)/gm,
  /"(?:GET |POST |PUT |PATCH |DELETE )?(\/v1\/[\w/{}.-]+)"/g,
];

export function declaredNames(source) {
  return new Set(declarations.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1])));
}

const escaped = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (text, name) => new RegExp(`(^|[^\\w])${escaped(name)}($|[^\\w])`).test(text);

/** Names the reference declares that the base code never mentions, which the hidden tests use and the story does not say. */
export function unnamed({ baseText, referenceSources, hiddenTests, story }) {
  const names = new Set(referenceSources.flatMap((source) => [...declaredNames(source)]));
  return [...names].filter((name) => !mentions(baseText, name) && hiddenTests.some((test) => mentions(test, name)) && !mentions(story, name)).sort();
}

const walk = (directory) => readdirSync(directory).flatMap((name) => (statSync(join(directory, name)).isDirectory() ? walk(join(directory, name)) : [join(directory, name)]));

export function checkTask(taskDirectory) {
  const task = JSON.parse(readFileSync(join(taskDirectory, 'task.json'), 'utf8'));
  const { mirror, baseSha, paths } = task.source;
  const git = (...args) => execFileSync('git', ['-C', mirror, ...args], { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
  // Every line of Go and schema as it was before the change: a name found there is not new.
  let baseText = '';
  try { baseText = git('grep', '-h', '-I', '', baseSha, '--', ...paths); } catch { /* nothing to search */ }
  const files = (kind) => { const root = join(taskDirectory, kind); return walk(root).map((path) => ({ path: relative(root, path), text: readFileSync(path, 'utf8') })); };
  return unnamed({ baseText, referenceSources: files('reference').filter(({ path }) => !path.endsWith('_test.go')).map(({ text }) => text),
    hiddenTests: files('hidden').map(({ text }) => text), story: [task.title, task.brief, ...task.acceptanceCriteria].join('\n') });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { suite: { type: 'string', default: 'niyama-replay' }, tasks: { type: 'string' } } });
  const directory = resolve(fileURLToPath(import.meta.url), '../../local-coder/suites', values.suite, 'tasks');
  let failed = 0;
  for (const id of values.tasks?.split(',') ?? readdirSync(directory).sort()) {
    const names = checkTask(join(directory, id));
    if (names.length) failed += 1;
    console.log(`${id.padEnd(24)} ${names.length ? `UNNAMED ${names.join(' ')}` : 'ok'}`);
  }
  process.exit(failed ? 1 : 0);
}
