#!/usr/bin/env node
// Can a hosted model's acceptance test tell a right change from a wrong one? For each story the writer sees the story and the code as it
// was before the change, never the reference solution or the hidden tests. Its test is then run against the reference (a failure is a false
// alarm) and against every saved attempt at that story, whose correctness the hidden tests already decided. Paid.
//
//   node evals/local-coder/test-writer-replay.mjs --suite niyama-replay --attempts results/<runId>,... [--model glm-5.3] [--repeats 1]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { loadSuite } from './lib/suite.mjs';
import { evalRoot, git, overlay, prepareWorkspace, toolEnvironment } from './lib/workspace.mjs';

const maximumSourceCharacters = 240_000;
const maximumWriterAttempts = 4;
const maximumTypeCharacters = 90_000;
const maximumHelperCharacters = 40_000;

/** The files the story may change, their existing tests, and nothing the solution added. */
export function writerSources(project, ownedPaths) {
  const paths = new Set();
  for (const owned of ownedPaths) {
    if (existsSync(join(project, owned)) && statSync(join(project, owned)).isFile()) paths.add(owned);
    const directory = dirname(owned);
    if (!existsSync(join(project, directory))) continue;
    const stem = owned.slice(directory.length + 1).replace(/(_test)?\.go$|(\.test)?\.[cm]?[jt]sx?$/, '');
    for (const name of readdirSync(join(project, directory))) if (name.startsWith(`${stem}_test.`) || name.startsWith(`${stem}.test.`)) paths.add(`${directory}/${name}`);
  }
  // Source before tests, so a large test file is what gets cut.
  // Then smallest first, so one very large file cannot push the others out.
  const size = (path) => statSync(join(project, path)).size;
  const isTest = (path) => Number(/_test\.|\.test\./.test(path));
  const ordered = [...paths].sort((a, b) => isTest(a) - isTest(b) || size(a) - size(b));
  let room = maximumSourceCharacters;
  return ordered.map((path) => {
    const text = readFileSync(join(project, path), 'utf8').slice(0, Math.max(0, room));
    room -= text.length;
    return { path, text };
  });
}

/**
 * What a test needs to drive existing code and the changed files alone do not show: the types of the package and of the module packages it
 * imports, and the smaller existing tests of the package, which show how requests and fixtures are built.
 */
export function writerReference(project, ownedPaths, shown = []) {
  const goFiles = (directory) => (existsSync(join(project, directory)) ? readdirSync(join(project, directory)).filter((name) => name.endsWith('.go')).map((name) => `${directory}/${name}`) : []);
  const owned = ownedPaths.filter((path) => path.endsWith('.go') && existsSync(join(project, path)));
  if (!owned.length) return { types: '', helpers: [] };
  let root = dirname(owned[0]);
  while (root !== '.' && !existsSync(join(project, root, 'go.mod'))) root = dirname(root);
  const modulePath = /^module\s+(\S+)/m.exec(readFileSync(join(project, root, 'go.mod'), 'utf8'))?.[1];
  const directories = new Set(owned.map((path) => dirname(path)));
  for (const path of owned) for (const [, imported] of readFileSync(join(project, path), 'utf8').matchAll(new RegExp(`"${modulePath}/([^"]+)"`, 'g'))) directories.add(join(root, imported));
  let types = '';
  for (const path of [...directories].flatMap(goFiles).filter((file) => !file.endsWith('_test.go'))) {
    const found = readFileSync(join(project, path), 'utf8').match(/^type \w+(?:\[[^\]]*\])? (?:struct|interface) \{(?:\}|[\s\S]*?^\})/gm);
    if (found) types += `// ${path}\n${found.join('\n')}\n`;
  }
  let room = maximumHelperCharacters;
  const helpers = [...new Set(owned.map((path) => dirname(path)))].flatMap(goFiles).filter((path) => path.endsWith('_test.go') && !shown.includes(path))
    .map((path) => ({ path, text: readFileSync(join(project, path), 'utf8') })).sort((a, b) => a.text.length - b.text.length)
    .filter(({ text }) => (text.length <= room ? (room -= text.length) >= 0 : false));
  return { types: types.slice(0, maximumTypeCharacters), helpers };
}

export function testTarget(task) {
  const sources = task.ownedPaths.filter((path) => !/_test\.go$|\.test\./.test(path));
  // In a change across packages the behaviour is observed at the API, and generated types alone have none.
  const source = sources.find((path) => path.includes('/httpapi/')) ?? sources.find((path) => !/generated|\/contracts\//.test(path)) ?? sources[0] ?? task.ownedPaths[0];
  if (task.language === 'go') {
    const directory = dirname(source);
    const module = task.validation.find((command) => command.executable === 'go').workingDirectory;
    return { path: `${directory}/zz_acceptance_test.go`, workingDirectory: module, executable: 'go', args: ['test', '-count=1', '-run', '^TestAcceptance', `./${directory.slice(module.length + 1) || '.'}`],
      rules: 'Write one Go test file in the same package as the code. Every test function name starts with TestAcceptance; prefix every helper, type and variable you declare at package level with acceptance, so nothing collides with other test files. Use only the standard library and what the module already imports.' };
  }
  const extension = /\.[cm]?tsx?$/.test(source) ? 'ts' : 'mjs';
  const path = `${dirname(source)}/zz-acceptance.test.${extension}`;
  return { path, workingDirectory: '.', executable: 'node', args: ['--test', path], rules: 'Write one test file for `node --test`, using node:test and node:assert/strict. Import the code by relative path with its file extension.' };
}

export function writerPrompt(task, target, sources, feedback, reference = { types: '', helpers: [] }) {
  return [
    'Write an acceptance test for the story below, BEFORE it is implemented. Someone else will implement it; your test decides whether their work is right.',
    '', target.rules,
    'Test behaviour through the functions, types and HTTP handlers that already exist, or that the story names. The implementer may choose any internal names, so never call a new function, method or field the story does not name. Do not assert exact wording, ordering or formatting the story does not require. Each assertion must follow from a sentence of the story or a criterion.',
    'The test must compile and FAIL on the current code, for the behaviour the story asks for.',
    'Steps that only prepare the scenario (building requests, seeding data, calling what already works) must succeed on the current code. Report a failure in such a step with a message starting "SETUP:", and a failed assertion about the story without it. Build requests from the type definitions and existing tests below; do not guess field names.',
    '', `The file will be saved as ${target.path} and run with: ${target.executable} ${target.args.join(' ')} (in ${target.workingDirectory}).`,
    '', 'Reply with the whole file in one fenced code block and nothing else.',
    '', `# Story\n${task.title}\n\n${task.brief}`, '', `# Acceptance criteria\n${task.acceptanceCriteria.map((criterion) => `- ${criterion}`).join('\n')}`,
    '', '# Current code', ...sources.map(({ path, text }) => `## ${path}\n\`\`\`\n${text}\n\`\`\``),
    ...(reference.types ? ['', '# Type definitions', '```', reference.types, '```'] : []),
    ...(reference.helpers.length ? ['', '# Other existing tests of the package (for how to set things up)', ...reference.helpers.map(({ path, text }) => `## ${path}\n\`\`\`\n${text}\n\`\`\``)] : []),
    ...(feedback ? ['', '# Your previous file was not usable', feedback] : []),
  ].join('\n');
}

export const codeBlock = (reply) => /```[a-zA-Z]*\n([\s\S]*?)\n```/.exec(String(reply ?? ''))?.[1] ?? null;

// A service's request logs would push the failure messages out of what is kept.
export const withoutLogs = (output) => output.split('\n').filter((line) => !/trace_id=|request_trace_id|severity=|^\d{4}\/\d\d\/\d\d |^\{"(level|time|severity)"/.test(line)).join('\n');

function run(project, task, target) {
  try {
    return { passed: true, output: execFileSync(target.executable, target.args, { cwd: join(project, target.workingDirectory), env: toolEnvironment(task.env), encoding: 'utf8', timeout: 600_000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 }) };
  } catch (error) { return { passed: false, output: withoutLogs(`${error.stdout ?? ''}${error.stderr ?? ''}`).slice(-4_000) }; }
}

// A test that could not be built says nothing about behaviour.
export const unbuildable = (output) => /\[build failed\]|\[setup failed\]|SyntaxError|ERR_MODULE_NOT_FOUND|does not provide an export/.test(output);

export function judge({ task, suiteDir, target, content, apply }) {
  const workspace = prepareWorkspace({ suiteDir, task });
  try {
    apply(workspace.project);
    mkdirSync(dirname(join(workspace.project, target.path)), { recursive: true });
    writeFileSync(join(workspace.project, target.path), content);
    const { passed, output } = run(workspace.project, task, target);
    return { passed, built: passed || !unbuildable(output), output };
  } finally { workspace.cleanup(); }
}

/** Saved attempts at a story: the patch and whether the hidden tests accepted it. Identical patches count once each, as they were each run. */
export function savedAttempts(runDirectories, taskId) {
  return runDirectories.flatMap((directory) => readFileSync(join(directory, 'runs.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .filter((record) => record.kind === 'task' && record.task === taskId && record.patchFile && existsSync(join(directory, record.patchFile)))
    .map((record) => ({ patch: join(directory, record.patchFile), right: record.components?.hidden === 1 })));
}

/** One story's test, written from the story and the code before the change, and kept only if it builds and fails there for a reason other than its own setup. */
export async function writeStoryTest({ task, suiteDir, model, key, call = hosted }) {
  const target = testTarget(task);
  const base = prepareWorkspace({ suiteDir, task });
  let sources;
  let reference;
  try { sources = writerSources(base.project, task.ownedPaths); reference = writerReference(base.project, task.ownedPaths, sources.map(({ path }) => path)); } finally { base.cleanup(); }
  const result = { content: null, target, writerAttempts: 0, tokens: { prompt: 0, completion: 0 } };
  let feedback = null;
  while (!result.content && result.writerAttempts < maximumWriterAttempts) {
    result.writerAttempts += 1;
    let reply;
    try { reply = await call({ model, prompt: writerPrompt(task, target, sources, feedback, reference), key }); }
    catch (error) { result.error = String(error.message).slice(0, 100); continue; }
    result.tokens.prompt += reply.tokens.prompt;
    result.tokens.completion += reply.tokens.completion;
    const candidate = codeBlock(reply.text);
    if (!candidate) { feedback = 'The reply had no complete fenced code block.'; continue; }
    const onBase = judge({ task, suiteDir, target, content: candidate, apply: () => {} });
    if (!onBase.built) { feedback = `It did not build against the current code:\n${onBase.output}`; continue; }
    if (onBase.passed) { feedback = 'It passed on the current code, so it does not test what the story adds.'; continue; }
    if (/SETUP:/.test(onBase.output)) { feedback = `Its own setup failed on the current code, so it does not yet test the story:\n${onBase.output}`; continue; }
    result.content = candidate;
  }
  return result;
}

/** Whether a written test accepts an attempt's patch. */
export function testAccepts({ task, suiteDir, written, patch }) {
  return judge({ task, suiteDir, target: written.target, content: written.content, apply: (project) => { execFileSync('git', ['-C', project, 'apply', '--whitespace=nowarn', '-'], { input: patch }); } }).passed;
}

export function tally(records) {
  const judged = records.flatMap((record) => record.attempts ?? []);
  const wrong = judged.filter((attempt) => !attempt.right);
  const right = judged.filter((attempt) => attempt.right);
  return { stories: records.length, usable: records.filter((record) => record.usable).length, referencePasses: records.filter((record) => record.usable && record.passesReference).length,
    wrong: wrong.length, wrongRejected: wrong.filter((attempt) => !attempt.passed).length, right: right.length, rightRejected: right.filter((attempt) => !attempt.passed).length };
}

/** A rate limit or a passing provider fault is waited out here, so it never costs the story one of the writer's attempts. */
export async function hosted({ model, prompt, key, send = fetch, wait = (ms) => new Promise((done) => { setTimeout(done, ms); }), waits = 20 }) {
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try { response = await request({ model, prompt, key, send }); } catch (error) { if (attempt >= waits) throw error; await wait(60_000); continue; }
    if ((response.status === 429 || response.status >= 500) && attempt < waits) { await wait(Math.min(300, Number(response.headers?.get('retry-after')) || 30 * (attempt + 1)) * 1000); continue; }
    return answer(response);
  }
}

function request({ model, prompt, key, send }) {
  return send('https://inference.do-ai.run/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(900_000),
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_completion_tokens: 32_000, reasoning_effort: 'low' }) });
}

async function answer(response) {
  const body = await response.json();
  if (!response.ok) throw new Error(`hosted_${response.status}`);
  return { text: body.choices?.[0]?.message?.content ?? '', tokens: { prompt: body.usage?.prompt_tokens ?? 0, completion: body.usage?.completion_tokens ?? 0 } };
}

async function main() {
  const { values } = parseArgs({ options: { suite: { type: 'string', default: 'niyama-replay' }, attempts: { type: 'string' }, model: { type: 'string', default: 'glm-5.3' }, repeats: { type: 'string', default: '1' }, tasks: { type: 'string' } } });
  const key = process.env.DIGITALOCEAN_MODEL_ACCESS_KEY;
  if (!values.attempts || !key) { console.error('--attempts and DIGITALOCEAN_MODEL_ACCESS_KEY are required'); process.exit(2); }
  const directories = values.attempts.split(',').map((path) => resolve(path));
  const { suiteDir, tasks, digest } = loadSuite(values.suite, { only: values.tasks?.split(',') ?? null });
  const runId = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-')}-test-writer`;
  const out = join(evalRoot, 'results-acceptance');
  mkdirSync(out, { recursive: true });
  const records = [];
  const save = () => writeFileSync(join(out, `${runId}.json`), `${JSON.stringify({ runId, kind: 'test-writer-replay', writer: 'v2 (types, existing tests, setup check)', suite: values.suite, suiteDigest: digest, model: values.model, summary: tally(records), records }, null, 2)}\n`);
  for (const task of tasks) {
    for (let repeat = 1; repeat <= Number(values.repeats); repeat += 1) {
      const written = await writeStoryTest({ task, suiteDir, model: values.model, key });
      const { content, target, ...writer } = written;
      const record = { task: task.id, repeat, usable: Boolean(content), ...writer };
      if (content) {
        Object.assign(record, { path: target.path, test: content });
        const reference = judge({ task, suiteDir, target, content, apply: (project) => overlay(project, join(suiteDir, 'tasks', task.id, 'reference')) });
        Object.assign(record, { passesReference: reference.passed, referenceBuilds: reference.built, ...(reference.passed ? {} : { referenceOutput: reference.output.slice(-1_500) }) });
        record.attempts = savedAttempts(directories, task.id).map(({ patch, right }) => {
          let applied = true;
          const result = judge({ task, suiteDir, target, content, apply: (project) => { try { git(project, 'apply', '--whitespace=nowarn', patch); } catch { applied = false; } } });
          return applied ? { right, passed: result.passed, built: result.built } : null;
        }).filter(Boolean);
      }
      records.push(record);
      save();
      const mine = tally([record]);
      console.log(`${task.id.padEnd(22)} #${repeat} ${record.usable ? `reference ${record.passesReference ? 'pass' : 'FAIL'} | wrong rejected ${mine.wrongRejected}/${mine.wrong} | right rejected ${mine.rightRejected}/${mine.right}` : `no usable test ${record.error ?? ''}`}`);
    }
  }
  console.log(`SUMMARY ${JSON.stringify(tally(records))}`);
  console.log(`tokens in ${records.reduce((sum, r) => sum + r.tokens.prompt, 0)} out ${records.reduce((sum, r) => sum + r.tokens.completion, 0)}`);
  console.log(`retained in ${join(out, `${runId}.json`)}`);
}

if (process.argv[1] === new URL(import.meta.url).pathname) await main();
