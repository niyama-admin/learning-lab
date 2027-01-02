// One story done as a chain of small slices: a planner splits it from the story and the old code, then the coder does the slices in
// order in one workspace, each in a fresh conversation. Only the finished workspace is graded; the planner never sees the hidden tests.
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { askReading, runAgentTask } from './agent-run.mjs';
import { deterministicGate, ledgerNote, restore, snapshot } from './deterministic-tools.mjs';
import { gradeWorkspace } from './grade.mjs';
import { prepareWorkspace, toolEnvironment } from './workspace.mjs';

export function slicingPrompt(task, { style = 'size' } = {}) {
  return [
    'Split this story into slices that a much weaker coder can do one at a time. Do not change anything.',
    'First read the existing files the story touches with the tools you have, then answer. A plan made without reading the code is not accepted.',
    '',
    'Rules:',
    '- 3 to 8 slices, done in the order given. After each slice the code must still build and the existing tests must pass.',
    ...(style === 'behaviour' ? ['- Slice by behaviour, not by file. Each slice adds one rule or capability that the story states, names it in its title, and includes the tests of that rule, in whichever files it needs. Shared types and contracts come first. The same file may appear in several slices.']
      : []),
    '- A slice changes about 150 lines or fewer, tests included, in as few files as possible. Put the tests of new behaviour in the slice that adds it.',
    '- The coder sees the whole story, your instructions for the current slice, and the code as the earlier slices left it. It does not see your other slices.',
    '- Say exactly which files, functions, types and signatures to add or change, and what existing code to reuse or follow. Use prose and one-line signatures. Do not write the implementation and do not use code blocks.',
    `- A slice may only change files from this list, and every file in it must belong to some slice: ${task.ownedPaths.join(', ')}`,
    '',
    'Reply with JSON and nothing else: {"slices":[{"title":"...","instructions":"...","files":["..."],"doneWhen":["..."]}]}',
    '', `# Story: ${task.title}`, '', task.brief, '', '# Acceptance criteria', ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
  ].join('\n');
}

/**
 * A weaker planner leaves files out. Rather than reject its plan, the files it missed become a last slice that sends the coder back to the
 * acceptance criteria for them, so the plan still covers the whole story. Used for local planners only.
 */
export function withClosingSlice(task, slices) {
  if (!Array.isArray(slices)) return slices;
  const covered = new Set(slices.flatMap((slice) => (Array.isArray(slice?.files) ? slice.files : [])));
  const missed = task.ownedPaths.filter((path) => !covered.has(path) && !/generated/.test(path));
  if (!missed.length) return slices;
  return [...slices, { title: 'Finish what the earlier slices left out', files: missed, doneWhen: task.acceptanceCriteria,
    instructions: `Check the whole story against the code as it stands now and complete whatever is missing. These files have not been changed yet and each needs its part of the story: ${missed.join(', ')}.` }];
}

/** What is wrong with a plan, in words the planner can act on. */
export function sliceProblems(task, slices, { bounded = true } = {}) {
  if (!Array.isArray(slices) || slices.length < 1 || (bounded && (slices.length < 2 || slices.length > 8))) return ['give 3 to 8 slices'];
  const problems = [];
  slices.forEach((slice, index) => {
    const name = `slice ${index + 1}`;
    if (!slice.title || !slice.instructions || !Array.isArray(slice.files) || !slice.files.length || !Array.isArray(slice.doneWhen) || !slice.doneWhen.length) problems.push(`${name} needs title, instructions, files and doneWhen`);
    else {
      const unknown = slice.files.filter((file) => !task.ownedPaths.includes(file));
      if (unknown.length) problems.push(`${name} names files outside the list: ${unknown.join(', ')}`);
      if (slice.instructions.includes('```')) problems.push(`${name} has a code block; describe the change in prose`);
    }
  });
  const covered = new Set(slices.flatMap((slice) => slice.files ?? []));
  const missed = task.ownedPaths.filter((path) => !covered.has(path) && !/generated/.test(path));
  if (missed.length) problems.push(`no slice changes: ${missed.join(', ')}`);
  return problems;
}

const readOnly = ['--permission-mode', 'default', '--setting-sources', 'project', '--strict-mcp-config', '--allowedTools', 'Read', 'Grep', 'Glob', '--disallowedTools', 'Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Task'];

function ask({ command, model, prompt, cwd, env }) {
  const inherited = Object.fromEntries(Object.entries(env).filter(([name]) => name === 'CLAUDE_CODE_OAUTH_TOKEN' || !/^(CLAUDE|ANTHROPIC)/.test(name)));
  return new Promise((resolve, reject) => {
    const child = execFile(command, ['-p', '--model', model, '--output-format', 'json', ...readOnly], { cwd, env: inherited, timeout: 1_800_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      let reply = null;
      try { reply = JSON.parse(stdout); } catch { /* no reply */ }
      if (!reply || reply.is_error) reject(new Error(String(reply?.result ?? stderr ?? error?.message).slice(0, 300)));
      else resolve(reply);
    });
    child.stdin.end(prompt);
  });
}

const isTest = (path) => /_test\.go$|\.test\.[jt]sx?$/.test(path);
const packageOf = (path) => dirname(path);

/**
 * A plan with no model: one slice per source file of the story, each with its own test file, ordered so that what a file imports comes
 * first. New packages go before everything that exists, then packages in the order their imports allow, then the rest by name.
 * The files are the ones the story owns; the imports are read from the code before the change.
 */
export function mechanicalSlices(task, readSource) {
  const owned = task.ownedPaths;
  const sources = owned.filter((path) => !isTest(path));
  const directories = [...new Set(owned.map(packageOf))];
  const existing = (directory) => owned.some((path) => !isTest(path) && packageOf(path) === directory && readSource(path) !== null)
    || false;
  const importedBy = new Map();
  for (const directory of directories) {
    const deps = new Set();
    for (const path of sources.filter((source) => packageOf(source) === directory)) {
      const text = readSource(path);
      if (text === null) continue;
      for (const [, target] of text.matchAll(/"([^"\n]+)"/g)) {
        const match = directories.find((other) => other !== directory && (target === other || target.endsWith(`/${other}`)));
        if (match) deps.add(match);
      }
    }
    importedBy.set(directory, deps);
  }
  const levels = new Map();
  const level = (directory, trail = new Set()) => {
    if (levels.has(directory)) return levels.get(directory);
    if (trail.has(directory)) return 0;
    trail.add(directory);
    const value = !existing(directory) ? -1 : Math.max(0, ...[...importedBy.get(directory)].map((dep) => level(dep, trail) + 1));
    levels.set(directory, value);
    return value;
  };
  const rank = (path) => [level(packageOf(path)), packageOf(path), /generated/.test(path) ? 0 : 1, path];
  const compare = (a, b) => { const x = rank(a); const y = rank(b); for (let i = 0; i < x.length; i += 1) { if (x[i] < y[i]) return -1; if (x[i] > y[i]) return 1; } return 0; };
  const ordered = [...sources].sort(compare);
  const tests = new Set(owned.filter(isTest));
  const partner = (source) => {
    const stem = source.replace(/\.[^.]+$/, '');
    return [...tests].filter((test) => test.replace(/_test\.go$|\.test\.[jt]sx?$/, '') === stem);
  };
  const slices = [];
  for (const source of ordered) {
    const own = partner(source);
    own.forEach((test) => tests.delete(test));
    const rest = ordered.filter((other) => other !== source).map((other) => other.split('/').at(-1));
    slices.push({ title: `Write ${source.split('/').at(-1)}`, files: [source, ...own],
      instructions: `Do the part of the story that belongs in ${source}${own.length ? `, with its tests in ${own.join(', ')}` : ''}. Read the story above and the code now in the repository, then write exactly what the story asks of this file: the names, signatures and behaviour it describes. The other files of the story are handled in other slices, in this order: ${ordered.map((other) => other.split('/').at(-1)).join(', ')}. Files earlier in that list are already done, so use their code as it stands; files later in the list are not yet written, so do not call anything the story places in them. Other files: ${rest.length}.`,
      doneWhen: [`${source.split('/').at(-1)} holds its part of the story`, 'the code builds'] });
  }
  // A test file with no source of its own goes after the source files of its package.
  for (const test of [...tests]) {
    const index = slices.map((slice) => packageOf(slice.files[0])).lastIndexOf(packageOf(test));
    const closing = { title: `Write ${test.split('/').at(-1)}`, files: [test], instructions: `Write the tests in ${test} that the story calls for, using the code the earlier slices wrote. Run them and fix what they find.`, doneWhen: ['the tests for the story pass'] };
    slices.splice(index === -1 ? slices.length : index + 1, 0, closing);
  }
  return slices;
}

// An Ollama model (name:tag) plans with read and search tools only; anything else is run through Claude Code, read-only.
export const isLocalPlanner = (model) => model.includes(':');

export async function planSlices({ task, suiteDir, model, style = 'size', command = 'claude', attempts = 3, baseUrl, fetchImpl }) {
  const workspace = prepareWorkspace({ suiteDir, task });
  if (model === 'mechanical') {
    try {
      const slices = mechanicalSlices(task, (path) => (existsSync(join(workspace.project, path)) ? readFileSync(join(workspace.project, path), 'utf8') : null));
      const problems = sliceProblems(task, slices, { bounded: false });
      if (problems.length) throw new Error(`no_usable_slices:${task.id}:${problems.join('; ')}`);
      return { planner: 'mechanical', attempts: 1, costUsd: 0, slices };
    } finally { workspace.cleanup(); }
  }
  try {
    let feedback = '';
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const prompt = slicingPrompt(task, { style }) + feedback;
      const reply = isLocalPlanner(model) ? await askReading({ task, workspace, prompt, model, baseUrl, ...(fetchImpl ? { fetchImpl } : {}) })
        : await ask({ command, model, prompt, cwd: workspace.project, env: toolEnvironment(task.env) });
      let slices = null;
      try { slices = JSON.parse(String(reply.result).slice(String(reply.result).indexOf('{'), String(reply.result).lastIndexOf('}') + 1)).slices; } catch { /* not JSON */ }
      if (isLocalPlanner(model)) slices = withClosingSlice(task, slices);
      const problems = sliceProblems(task, slices);
      if (!problems.length) return { planner: model, attempts: attempt, costUsd: reply.total_cost_usd ?? null, ...(reply.turns ? { turns: reply.turns } : {}), slices };
      feedback = `\n\nYour last plan was not usable: ${problems.join('; ')}.`;
    }
    throw new Error(`no_usable_slices:${task.id}`);
  } finally { workspace.cleanup(); }
}

/** Where one planner's plans for a suite are kept. */
export const planDirectory = (suite, model, style = 'size') => (style === 'behaviour' ? `${suite}--${model.replace(/[^a-z0-9.-]+/gi, '-')}-behaviour` : model === 'mechanical' ? `${suite}--mechanical` : isLocalPlanner(model) ? `${suite}--${model.replace(/[^a-z0-9.-]+/gi, '-')}` : suite);

/** The story as the coder gets it for one slice. The whole story stays in the brief so the slices agree on names. */
export function sliceTask(task, slices, index, { maxTurns, ledger = null, covers = [], gate = null, retryNote = '' }) {
  const slice = slices[index];
  return { ...task,
    brief: [task.brief, '', `# Your part now: slice ${index + 1} of ${slices.length}, ${slice.title}`,
      `Do only this slice. Earlier slices are already in the code; later ones are not your job.${index ? ' If an earlier slice left the build broken, fix that first.' : ''}`,
      '', slice.instructions, ...(covers.length ? ['', ledgerNote(ledger, covers)] : []), ...(retryNote ? ['', retryNote] : [])].join('\n'),
    ...(gate ? { gate } : {}),
    acceptanceCriteria: slice.doneWhen,
    planPaths: slice.files,
    requireTest: slice.files.some((file) => /_test\.|\.test\./.test(file)),
    maxTurns, timeLimitSeconds: 2400 };
}

/** Whether the story's build command still passes: a slice that ran out of turns on a broken build is not worth carrying forward. */
function buildsClean(task, project) {
  const command = task.validation.find((item) => item.id === 'go-build');
  if (!command) return true;
  const result = spawnSync(command.executable, command.arguments, { cwd: join(project, command.workingDirectory ?? '.'), env: toolEnvironment(task.env), encoding: 'utf8', timeout: (command.timeoutSeconds ?? 300) * 1000 });
  return result.status === 0;
}

/** The whole story again, over what the slices left, with what the automatic checks found. */
export const gateFinishTask = (task, problems, ledger, { maxTurns }) => ({ ...task,
  brief: [task.brief, '', '# Where things stand', 'Earlier steps have already written this story in the code. Automatic checks of the finished change found the problems below. Do not rewrite what works; fix exactly these.',
    ...problems.map((problem) => `- ${problem}`), ...(ledger ? ['', ledgerNote(ledger, ledger.requirements.map((item) => item.id))] : [])].join('\n'),
  maxTurns, timeLimitSeconds: maxTurns > 100 ? maxTurns * 40 : 3600 });

export async function runSliced({ task, suiteDir, suite, model, repeat, plan, written = null, tools = false, toolOptions = {}, ledger = null, finalRounds = 2, finalTurns = 100, turnsPerSlice = 80, baseUrl, reasoningEffort, log = () => {}, run = runAgentTask }) {
  const workspace = prepareWorkspace({ suiteDir, task });
  const started = performance.now();
  try {
    const records = [];
    const labels = [];
    const state = { mutated: new Set() };
    const moduleDir = task.validation.find((item) => item.id === 'go-test')?.workingDirectory ?? '.';
    const gateFor = (covers, options = {}) => ({ project }) => deterministicGate({ project, env: toolEnvironment(task.env), moduleDir, ledger, covers, options: { ...toolOptions, ...options }, state });
    for (let index = 0; index < plan.slices.length; index += 1) {
      const covers = tools ? (ledger?.covers?.[index] ?? []) : [];
      const options = (retryNote = '') => ({ maxTurns: turnsPerSlice, retryNote, ...(tools ? { ledger, covers, gate: gateFor(covers) } : {}) });
      const saved = tools ? snapshot(workspace.project) : null;
      let record = await run({ task: sliceTask(task, plan.slices, index, options()), suiteDir, suite, model, repeat, baseUrl, reasoningEffort, workspace, graded: false, log });
      log({ slice: index + 1, of: plan.slices.length, turns: record.turns, endReason: record.endReason });
      // A slice that ran out of turns or time on a broken build is thrown away and done once more, smaller, instead of being built on.
      if (tools && !['settled', 'final_answer'].includes(record.endReason) && !buildsClean(task, workspace.project)) {
        records.push(record); labels.push(`${plan.slices[index].title} (discarded)`);
        restore(workspace.project, saved);
        record = await run({ task: sliceTask(task, plan.slices, index, options('A first attempt at this slice ran out of turns and left the code not building, so it was thrown away. Make the smallest change that does the slice and builds; skip anything the slice does not need.')), suiteDir, suite, model, repeat, baseUrl, reasoningEffort, workspace, graded: false, log });
        log({ slice: index + 1, of: plan.slices.length, retry: true, turns: record.turns, endReason: record.endReason });
      }
      records.push(record); labels.push(plan.slices[index].title);
    }
    if (written) {
      const record = await run({ task: finishTask(task, written, { maxTurns: 120 }), suiteDir, suite, model, repeat, baseUrl, reasoningEffort, workspace, graded: false, log });
      records.push(record); labels.push('Finish against the acceptance test');
      log({ slice: 'finish', of: plan.slices.length, turns: record.turns, endReason: record.endReason });
    }
    // The whole change is checked once more: every rule tagged, added lines run, conditions that matter. What it finds goes back for up to two rounds.
    if (tools) {
      for (let round = 1; round <= finalRounds; round += 1) {
        const { problems, detail } = gateFor((ledger?.requirements ?? []).map((item) => item.id))({ project: workspace.project });
        log({ gate: round, problems: problems.length, ...detail });
        if (!problems.length) break;
        const record = await run({ task: gateFinishTask(task, problems, ledger, { maxTurns: finalTurns }), suiteDir, suite, model, repeat, baseUrl, reasoningEffort, workspace, graded: false, log });
        records.push(record); labels.push(`Fix what the final checks found (round ${round})`);
      }
    }
    const sum = (name) => records.reduce((total, record) => total + (record[name] ?? 0), 0);
    return { kind: 'task', model, task: task.id, family: task.family, repeat, ...gradeWorkspace({ task, suiteDir, project: workspace.project }),
      turns: sum('turns'), toolCalls: sum('toolCalls'), toolErrors: sum('toolErrors'), protocolErrors: sum('protocolErrors'), continuations: sum('continuations'), proxy: {},
      tokens: records.reduce((total, { tokens }) => ({ prompt: total.prompt + tokens.prompt, completion: total.completion + tokens.completion }), { prompt: 0, completion: 0 }),
      endReason: records.at(-1).endReason, seconds: Math.round((performance.now() - started) / 100) / 10,
      planner: plan.planner, acceptance: Boolean(written), tools, slices: records.map((record, index) => ({ title: labels[index], turns: record.turns, endReason: record.endReason, seconds: record.seconds })),
      trace: records.flatMap((record, index) => record.trace.map((turn) => ({ ...turn, slice: index + 1 }))) };
  } finally { workspace.cleanup(); }
}

const acceptanceNote = (target) => `# The acceptance test
A test of this story was written before you started: ${target.path}. It fails on the code as it was before the story. You cannot edit it. Read it first, run it with the validation command \`acceptance\`, and change your code until it passes. A failure shows which rule of the story is not done yet. If it fails for a reason the story does not give, say so in your final reply and leave the code as the story describes it.`;

/** The story with its acceptance test in view: the file is readable, the check is one more required command, and the brief says what it is for. */
export function withAcceptance(task, written, extra = '') {
  const { target, content } = written;
  return { ...task, brief: [task.brief, ...(extra ? ['', extra] : []), '', acceptanceNote(target)].join('\n'),
    readPaths: [...(task.readPaths ?? []), target.path],
    validation: [...task.validation, { id: 'acceptance', executable: target.executable, arguments: target.args, workingDirectory: target.workingDirectory, timeoutSeconds: 600 }],
    visibleFile: { path: target.path, content } };
}

/** The last stage of a sliced story: the whole story again, now with its acceptance test, over what the slices left. */
export const finishTask = (task, written, { maxTurns }) => ({ ...withAcceptance(task, written, '# Where things stand\nEarlier steps have already written most of this story in the code. Check the whole story against the code as it is now, and finish what is missing or wrong.'),
  maxTurns, timeLimitSeconds: 3600 });
