#!/usr/bin/env node
// Writes one acceptance test per story, from the story text and the code before the change, with a stronger model; keeps those that build
// and fail on the old code for the behaviour. Whether each also passes the reference solution is recorded for the report and never used to rewrite it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { claudeCall } from './lib/claude-call.mjs';
import { loadSuite } from './lib/suite.mjs';
import { evalRoot, overlay } from './lib/workspace.mjs';
import { judge, writeStoryTest } from './test-writer-replay.mjs';

const { values } = parseArgs({ options: { suite: { type: 'string', default: 'niyama-replay-hard' }, model: { type: 'string', default: 'claude-sonnet-5-5' }, tasks: { type: 'string' } } });
const { suite, suiteDir, tasks } = loadSuite(values.suite, { only: values.tasks?.split(',') ?? null });
const directory = join(evalRoot, 'acceptance', suite.name);
mkdirSync(directory, { recursive: true });
for (const task of tasks) {
  const written = await writeStoryTest({ task, suiteDir, model: values.model, key: null, call: ({ model, prompt }) => claudeCall({ model, prompt }) });
  const passesReference = written.content ? judge({ task, suiteDir, target: written.target, content: written.content, apply: (project) => overlay(project, join(suiteDir, 'tasks', task.id, 'reference')) }).passed : null;
  writeFileSync(join(directory, `${task.id}.json`), `${JSON.stringify({ writer: values.model, usable: Boolean(written.content), passesReference, writerAttempts: written.writerAttempts, tokens: written.tokens, target: written.target, content: written.content }, null, 2)}\n`);
  console.log(`${task.id.padEnd(20)} usable ${Boolean(written.content)} attempts ${written.writerAttempts} passes the reference ${passesReference}`);
}
