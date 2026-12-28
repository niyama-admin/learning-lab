#!/usr/bin/env node
// Writes the brief of each replayed story from the merged change with a stronger model, then checks it for fairness: every name the hidden tests
// use and the change introduced must appear in the brief, or an implementer cannot pass. The brief says what the code must do, never how.
//   node evals/replay/draft-briefs.mjs --suite kubectl-replay --stories evals/replay/kubectl.stories.json --mirror <clone> [--model claude-sonnet-5-5]
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { claudeCall } from '../local-coder/lib/claude-call.mjs';
import { checkTask } from './check-fairness.mjs';

const { values } = parseArgs({ options: { suite: { type: 'string' }, stories: { type: 'string' }, mirror: { type: 'string' }, model: { type: 'string', default: 'claude-sonnet-5-5' }, tasks: { type: 'string' } } });
const mirror = resolve(values.mirror);
const suiteDir = join(new URL('../local-coder/suites', import.meta.url).pathname, values.suite);
const storiesFile = resolve(values.stories);
const file = JSON.parse(readFileSync(storiesFile, 'utf8'));
const git = (...args) => execFileSync('git', ['-C', mirror, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const walk = (directory) => readdirSync(directory).flatMap((name) => (statSync(join(directory, name)).isDirectory() ? walk(join(directory, name)) : [join(directory, name)]));

const prompt = (story, message, diff, tests, missing) => [
  'You write the problem statement ("brief") for a software task. A developer who has not seen the solution will implement it from your brief alone, in the repository as it was before the change. Their work is judged by hidden tests, so the brief must let them pass those tests, and must not hand over the solution.',
  '', 'Rules:',
  '- Say what the code must do: inputs, outputs, messages, flags, edge cases the tests check. Do not describe how to write it, and do not paste code.',
  '- Name every function, type, field, flag, error text or message that the hidden tests call or compare and that is new in the change. Say what it does, with its exact name and signature as the tests use it.',
  '- Where a test compares exact text (an error message, output line, flag description), give that text exactly.',
  '- 80 to 250 words. Plain prose, no headings. Then 2 to 5 acceptance criteria, each one checkable sentence.',
  '- Reply with only JSON: {"title": "...", "brief": "...", "criteria": ["..."]}.',
  ...(missing.length ? ['', `A check found that the brief you wrote earlier did not mention these names, which the hidden tests use: ${missing.join(', ')}. Name them, and say what each does.`] : []),
  '', `Commit message:\n${message}`, '', `Source change (what the developer must end up with, hidden from them):\n${diff}`, '', `Hidden tests:\n${tests}`].join('\n');

for (const story of file.stories) {
  if (values.tasks && !values.tasks.split(',').includes(story.id)) continue;
  const directory = join(suiteDir, 'tasks', story.id);
  try { statSync(directory); } catch { continue; }
  const task = JSON.parse(readFileSync(join(directory, 'task.json'), 'utf8'));
  const message = git('log', '-1', '--format=%B', story.commit);
  const diff = git('diff', `${story.commit}^1`, story.commit, '--', ...task.origin.sources).slice(0, 60_000);
  const tests = walk(join(directory, 'hidden')).map((path) => `// ${relative(join(directory, 'hidden'), path)}\n${readFileSync(path, 'utf8')}`).join('\n').slice(0, 60_000);
  let missing = [];
  let written = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const reply = await claudeCall({ model: values.model, prompt: prompt(story, message, diff, tests, missing) });
    const json = /\{[\s\S]*\}/.exec(reply.text)?.[0];
    try { written = JSON.parse(json); } catch { continue; }
    task.title = written.title; task.brief = written.brief; task.acceptanceCriteria = [...written.criteria, 'Tests cover the new behaviour.'];
    writeFileSync(join(directory, 'task.json'), `${JSON.stringify(task, null, 2)}\n`);
    missing = checkTask(directory);
    if (!missing.length) break;
  }
  Object.assign(story, { title: task.title, brief: task.brief, criteria: task.acceptanceCriteria.slice(0, -1), unnamed: missing });
  console.log(`${story.id.padEnd(12)} brief ${written ? 'written' : 'FAILED'} words ${written ? written.brief.split(/\s+/).length : 0} unnamed ${missing.length ? missing.join(',') : 'none'}`);
  writeFileSync(storiesFile, `${JSON.stringify(file, null, 1)}\n`);
}
