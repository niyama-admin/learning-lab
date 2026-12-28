import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { placeholderLines, planCoverage } from '../../../src/runtime/plan-coverage.mjs';
import { overlay, readChanges, toolEnvironment } from './workspace.mjs';

/** Weights of the quality score, in the README. Hidden tests carry the most because they are the only check of behaviour. */
export const weights = Object.freeze({ hidden: 0.55, static: 0.15, coverage: 0.10, stubs: 0.10, diff: 0.10 });

export function runCommand(project, command, { timeoutMs = 180_000, env = toolEnvironment() } = {}) {
  const result = spawnSync(command.executable, command.arguments ?? [], { cwd: join(project, command.workingDirectory ?? '.'), env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  return { exit: result.status ?? (result.signal ? 124 : 1), output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** Counts of passed and failed tests from a command's output, by the parser the task names. */
export function parseTests(parse, output, { testPrefix = '' } = {}) {
  if (parse === 'tap') {
    const number = (name) => Number(new RegExp(`^# ${name} (\\d+)`, 'm').exec(output)?.[1] ?? 0);
    return { passed: number('pass'), failed: number('fail') };
  }
  if (parse === 'go-json') {
    const finished = new Map();
    for (const line of output.split('\n')) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.Test && event.Test.startsWith(testPrefix) && !event.Test.includes('/') && ['pass', 'fail'].includes(event.Action)) finished.set(`${event.Package}.${event.Test}`, event.Action);
    }
    return { passed: [...finished.values()].filter((action) => action === 'pass').length, failed: [...finished.values()].filter((action) => action === 'fail').length };
  }
  if (parse === 'tf-test') {
    // `tofu test -no-color` ends with "Success! 7 passed, 0 failed." or "Failure! 5 passed, 2 failed."
    const summary = /(\d+) passed, (\d+) failed/.exec(output);
    return { passed: Number(summary?.[1] ?? 0), failed: Number(summary?.[2] ?? 0) };
  }
  return { passed: 0, failed: 0 };
}

/**
 * Grades a workspace after an agent run: the visible checks, the hidden tests (laid over a copy so nothing the agent did can touch
 * them), the plan check ACP applies in production, the stub check and the size of the change. Returns the 0-1 score, its parts and
 * whether the run counts as a success: every hidden test and static check passes, there is no stub, and a required test was added.
 */
export function gradeWorkspace({ task, suiteDir, project }) {
  const changes = readChanges(project);
  const role = task.requireTest ? 'frontend_engineer' : 'devops_engineer';
  const coverage = planCoverage({ changedPaths: changes.changedPaths, allowedWritePaths: task.ownedPaths, role, addedByPath: changes.addedByPath });
  // A line the real change itself contains (upstream wording such as "hard-coded" in a comment) is not a stub; the story lists those.
  const stubs = placeholderLines(changes.addedByPath).filter((line) => !(task.placeholderAllow ?? []).some((allowed) => line.includes(allowed.slice(0, 90))));
  const coverageProblems = coverage.problems.filter((problem) => !problem.startsWith('The candidate adds placeholder code'));
  const outside = changes.changedPaths.filter((path) => !task.ownedPaths.some((owned) => (owned.endsWith('/') ? path.startsWith(owned) : path === owned)));

  const staticResults = task.validation.map((command) => ({ id: command.id, ...runCommand(project, command, { timeoutMs: (command.timeoutSeconds ?? 120) * 1000, env: toolEnvironment(task.env) }) }));
  const staticFraction = staticResults.filter((result) => result.exit === 0).length / Math.max(1, staticResults.length);

  const scratch = mkdtempSync(join(tmpdir(), 'acp-local-coder-grade-'));
  let hiddenPassed = 0;
  let gatesOk = true;
  const hiddenResults = [];
  try {
    const copy = join(scratch, 'project');
    cpSync(project, copy, { recursive: true, verbatimSymlinks: true });
    overlay(copy, join(suiteDir, 'tasks', task.id, task.hidden.overlay ?? 'hidden'));
    for (const command of task.hidden.commands) {
      const result = runCommand(copy, command, { timeoutMs: 240_000, env: toolEnvironment(task.env) });
      const tests = parseTests(command.parse, result.output, command);
      hiddenResults.push({ id: command.id, exit: result.exit, ...tests, tail: result.output.slice(-600) });
      if (command.parse === 'exit') { if (result.exit !== 0) gatesOk = false; } else hiddenPassed += Math.min(tests.passed, task.hidden.expectedTests);
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  const hiddenFraction = Math.min(1, hiddenPassed / Math.max(1, task.hidden.expectedTests));

  const maximum = task.diff?.maxChangedLines ?? 100;
  const diffScore = outside.length ? 0 : changes.changedLines === 0 ? 0 : changes.changedLines <= maximum ? 1 : Math.max(0, 1 - (changes.changedLines - maximum) / maximum);
  const components = { hidden: hiddenFraction, static: staticFraction, coverage: coverageProblems.length === 0 ? 1 : 0, stubs: stubs.length === 0 ? 1 : 0, diff: diffScore };
  const score = Object.entries(weights).reduce((sum, [name, weight]) => sum + weight * components[name], 0);
  const success = hiddenFraction === 1 && gatesOk && staticFraction === 1 && components.stubs === 1 && components.coverage === 1 && outside.length === 0;
  return { score: Math.round(score * 1000) / 1000, components, success, changedPaths: changes.changedPaths, changedLines: changes.changedLines,
    addedLines: [...new Set(Object.entries(changes.addedByPath).flatMap(([path, lines]) => lines.map((line) => line.trim()).filter((line) => line.length > 3)))].slice(0, 400),
    patch: changes.patch, details: { staticResults: staticResults.map(({ id, exit, output }) => ({ id, exit, tail: exit === 0 ? '' : output.slice(-500) })), hiddenResults, coverageProblems, stubs: stubs.slice(0, 5), outside } };
}
