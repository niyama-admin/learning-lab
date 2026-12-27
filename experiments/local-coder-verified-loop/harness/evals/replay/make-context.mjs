#!/usr/bin/env node
// Writes the extra context each replay task would get, one file per task and variant, for `run-eval.mjs --context <dir>`. The files hold the
// repository's code, so they are generated on this machine and git-ignored.
//   node evals/replay/make-context.mjs --mirror /path/to/niyama-agents [--suite niyama-replay] [--recipe recipes.md]
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { examplesSection, workedExamples } from '../../src/runtime/worked-examples.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const { values } = parseArgs({ options: { mirror: { type: 'string' }, suite: { type: 'string', default: 'niyama-replay' }, recipe: { type: 'string' }, module: { type: 'string', default: 'platform/trust-memory-services' } } });
if (!values.mirror) { console.error('--mirror is required'); process.exit(2); }
const git = (...args) => execFileSync('git', ['-C', resolve(values.mirror), ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const tasksDir = join(here, '..', 'local-coder', 'suites', values.suite, 'tasks');
const out = join(here, 'context', values.suite);
const recipe = values.recipe ? `## How work is done in this part of the repository\n\n${readFileSync(values.recipe, 'utf8').trim()}` : '';

for (const id of readdirSync(tasksDir)) {
  const task = JSON.parse(readFileSync(join(tasksDir, id, 'task.json'), 'utf8'));
  const examples = workedExamples({ git, baseSha: task.source.baseSha, module: values.module, story: `${task.title}\n${task.brief}`, paths: task.ownedPaths });
  const variants = { examples: examplesSection(examples), ...(recipe ? { recipes: recipe, both: [recipe, examplesSection(examples)].filter(Boolean).join('\n\n') } : {}) };
  for (const [name, text] of Object.entries(variants)) { mkdirSync(join(out, name), { recursive: true }); writeFileSync(join(out, name, `${id}.md`), text); }
  console.log(`${id.padEnd(22)} ${examples.map((example) => `${example.sha.slice(0, 8)} ${example.title.slice(0, 55)}`).join(' | ')}`);
}
console.log(`written to ${out}`);
