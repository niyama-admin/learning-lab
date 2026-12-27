#!/usr/bin/env node
// Proves a suite can be trusted before any model is blamed for it: for every task the untouched base must fail, the reference
// solution must pass completely, and the stub (a placeholder answer that makes the visible checks pass) must not count as a success.
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { gradeWorkspace } from './lib/grade.mjs';
import { checkToolConfiguration } from './lib/tool-check.mjs';
import { loadSuite } from './lib/suite.mjs';
import { overlay, prepareWorkspace } from './lib/workspace.mjs';

const { values } = parseArgs({ options: { suite: { type: 'string', default: 'generic' }, tasks: { type: 'string' } } });
const { suiteDir, tasks, skipped } = loadSuite(values.suite, { only: values.tasks?.split(',') ?? null });
if (skipped.length) console.log(`skipped (no task directory yet): ${skipped.join(', ')}`);
let failures = 0;
const check = (label, ok, detail = '') => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` ${detail}` : ''}`); if (!ok) failures += 1; };

for (const task of tasks) {
  console.log(task.id);
  { const probe = prepareWorkspace({ suiteDir, task }); try { const tools = checkToolConfiguration({ task, workspaceRoot: probe.root }); check("the tool executor accepts the task's paths and commands", tools.ok, tools.detail); } finally { probe.cleanup(); } }
  const variants = [['base', null], ['reference', 'reference'], ['stub', 'stub']];
  for (const [name, directory] of variants) {
    if (directory && !(await import('node:fs')).existsSync(join(suiteDir, 'tasks', task.id, directory))) { if (name === 'reference') check('has a reference solution', false); continue; }
    const workspace = prepareWorkspace({ suiteDir, task });
    try {
      if (directory) overlay(workspace.project, join(suiteDir, 'tasks', task.id, directory));
      const grade = gradeWorkspace({ task, suiteDir, project: workspace.project });
      const summary = `score ${grade.score} hidden ${grade.components.hidden} static ${grade.components.static} stubs ${grade.components.stubs}`;
      if (name === 'base') check('the untouched base does not succeed', !grade.success && grade.score < 0.7, summary);
      if (name === 'reference') check('the reference solves it completely', grade.success && grade.score >= 0.9, `${summary}${grade.success ? '' : ` ${JSON.stringify(grade.details.hiddenResults.map((r) => [r.id, r.passed, r.failed, r.exit]))} ${JSON.stringify(grade.details.coverageProblems)}`}`);
      if (name === 'stub') check('a stub is not a success and costs the stub score', !grade.success && grade.components.stubs === 0, summary);
    } finally { workspace.cleanup(); }
  }
}
console.log(failures ? `\n${failures} check(s) failed` : '\nsuite is sound');
process.exit(failures ? 1 : 0);
