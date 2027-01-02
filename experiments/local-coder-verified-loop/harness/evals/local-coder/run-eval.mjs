#!/usr/bin/env node
// Runs models against a suite and retains the result under results/<runId>/ (committed to the repository).
//
//   node evals/local-coder/run-eval.mjs --models qwen3-coder:30b,gpt-oss:20b --label first-comparison
//     [--suite generic] [--repeats 3] [--protocol-repeats 10] [--tasks id,id] [--families ui-ts,backend-go]
//     [--skip-protocol] [--skip-tasks] [--ollama http://127.0.0.1:11434] [--notes "..."]
//     [--thinking none|low|medium|high]  how hard the model may think each turn (default: the model's own, thinking on)
//     [--context dir]  append dir/<task id>.md to each task's first message (see evals/replay/make-context.mjs)
//     [--defect-fixer model]  with --defect-review, findings go to this hosted model instead of back to the coder; paid
//     [--provider digitalocean]  run --models on the hosted endpoint (a frontier baseline); paid, no protocol samples
//     [--provider claude-code]  run --models through the Claude Code CLI on the same stories (a frontier baseline); uses your plan, no protocol samples
//     [--retry-writer model]  a hosted model writes an acceptance test per attempt; the coder is retried until its change passes it; paid
//     [--retry-attempts 3]
//     [--slices <model>]  a planner splits each story into slices the coder does one at a time (plans are kept in slices/<suite>/)
//     [--slice-style size|behaviour]  how the planner is told to cut the story
//     [--acceptance]  give the coder the story's acceptance test (from acceptance/<suite>/, see write-acceptance.mjs) as a check to pass
//     [--max-turns <n>]  turn cap for an attempt, or for each slice
//     [--no-checks]  the arm without the loop's feedback: no validation tool, no send-backs, no plan notes
//     [--defect-review]  add production's hosted bug review (needs DIGITALOCEAN_MODEL_ACCESS_KEY; paid)
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import os from 'node:os';

import { runAgentTask } from './lib/agent-run.mjs';
import { runClaudeCodeTask } from './lib/claude-code-run.mjs';
import { runWithRetries } from './lib/retry-run.mjs';
import { planDirectory, planSlices, runSliced, withAcceptance } from './lib/slice-run.mjs';
import { testAccepts, writeStoryTest } from './test-writer-replay.mjs';
import { runCase } from './lib/protocol.mjs';
import { openRun } from './lib/results-store.mjs';
import { createDefectReviewer, defaultDefectModel } from '../../src/runtime/local-defect-review.mjs';
import { DigitalOceanModelGateway } from '../../src/runtime/digitalocean-model-gateway.mjs';
import { loadSuite } from './lib/suite.mjs';
import { evalRoot } from './lib/workspace.mjs';

const { values } = parseArgs({ options: {
  models: { type: 'string' }, label: { type: 'string', default: 'eval' }, suite: { type: 'string', default: 'generic' }, repeats: { type: 'string' }, 'protocol-repeats': { type: 'string' },
  tasks: { type: 'string' }, families: { type: 'string' }, 'skip-protocol': { type: 'boolean' }, 'skip-tasks': { type: 'boolean' }, tools: { type: 'string' }, ledgers: { type: 'string' }, 'final-rounds': { type: 'string' }, 'final-turns': { type: 'string' }, ollama: { type: 'string', default: 'http://127.0.0.1:11434' }, notes: { type: 'string' }, 'defect-review': { type: 'boolean' }, 'defect-fixer': { type: 'string' }, 'retry-writer': { type: 'string' }, 'no-checks': { type: 'boolean' }, slices: { type: 'string' }, 'max-turns': { type: 'string' }, acceptance: { type: 'boolean' }, 'slice-style': { type: 'string', default: 'size' }, 'retry-attempts': { type: 'string', default: '3' }, provider: { type: 'string', default: 'ollama' }, context: { type: 'string' }, thinking: { type: 'string' },
} });
if (!values.models) { console.error('--models is required (comma-separated Ollama model names)'); process.exit(2); }
const models = values.models.split(',').map((name) => name.trim()).filter(Boolean);
const { suite, suiteDir, tasks: allTasks, skipped, digest } = loadSuite(values.suite, { only: values.tasks?.split(',') ?? null });
const families = values.families?.split(',') ?? null;
const tasks = allTasks.filter((task) => !families || families.includes(task.family));
const repeats = Number(values.repeats ?? suite.defaults.repeats);
const protocolRepeats = Number(values['protocol-repeats'] ?? suite.defaults.protocolRepeats);
const cases = JSON.parse(readFileSync(join(suiteDir, suite.protocol), 'utf8')).cases;
const tools = JSON.parse(readFileSync(join(evalRoot, 'lib', 'tools.schema.json'), 'utf8'));
const sh = (command, args) => { try { return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };

const installed = new Map((sh('ollama', ['list']) ?? '').split('\n').slice(1).filter(Boolean).map((line) => { const [name, id, size] = line.split(/\s{2,}/); return [name, { id, size }]; }));
const hosted = values.provider === 'digitalocean' ? { accessKey: process.env.DIGITALOCEAN_MODEL_ACCESS_KEY } : null;
if (hosted && (!hosted.accessKey || !values['skip-protocol'])) { console.error('--provider digitalocean needs DIGITALOCEAN_MODEL_ACCESS_KEY and --skip-protocol'); process.exit(2); }
if (hosted) for (const model of models) installed.set(model, { id: 'hosted', size: null });
const claudeCode = values.provider === 'claude-code';
if (claudeCode && !values['skip-protocol']) { console.error('--provider claude-code needs --skip-protocol'); process.exit(2); }
if (claudeCode) for (const model of models) installed.set(model, { id: sh('claude', ['--version']) ?? 'claude-code', size: null });
for (const model of models) if (!installed.has(model)) { console.error(`model ${model} is not installed (ollama pull ${model})`); process.exit(2); }

let defectReview = null;
const reviewUsage = { calls: 0, failed: 0, inputTokens: 0, outputTokens: 0 };
if (values['defect-review']) {
  if (!process.env.DIGITALOCEAN_MODEL_ACCESS_KEY) { console.error('--defect-review needs DIGITALOCEAN_MODEL_ACCESS_KEY'); process.exit(2); }
  defectReview = createDefectReviewer({ gateway: new DigitalOceanModelGateway({ modelAccessKey: process.env.DIGITALOCEAN_MODEL_ACCESS_KEY }), log: (_level, event, detail) => {
    if (event === 'local_defect_review') { reviewUsage.calls += 1; reviewUsage.inputTokens += detail.inputTokens; reviewUsage.outputTokens += detail.outputTokens; } else reviewUsage.failed += 1;
  } });
}

if (values['defect-fixer'] && !defectReview) { console.error('--defect-fixer needs --defect-review'); process.exit(2); }
const fixer = values['defect-fixer'] ? { model: values['defect-fixer'], accessKey: process.env.DIGITALOCEAN_MODEL_ACCESS_KEY } : null;

const retryWriter = values['retry-writer'] ?? null;
if (retryWriter && !process.env.DIGITALOCEAN_MODEL_ACCESS_KEY) { console.error('--retry-writer needs DIGITALOCEAN_MODEL_ACCESS_KEY'); process.exit(2); }

const contextFor = (id) => { if (!values.context) return ''; return readFileSync(join(values.context, `${id}.md`), 'utf8'); };
for (const task of tasks) contextFor(task.id);

// The acceptance test of a story, written beforehand; a story whose writer produced nothing usable runs without one.
function acceptanceFor(task) {
  const file = join(evalRoot, 'acceptance', suite.name, `${task.id}.json`);
  const written = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  // A test that rejects the merged change would fail good work, so only a test the reference solution passes is given.
  return written?.content && written.passesReference === true ? written : null;
}

// The requirement ledger of a story (what its rules are and which slice owns each), when the deterministic tools are asked for.
function ledgerFor(task) {
  if (!values.tools) return null;
  const file = join(values.ledgers ?? join(evalRoot, 'ledgers', suite.name), `${task.id}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}

// A story's plan is made once and reused, so every run of it works from the same slices.
async function slicesFor(task) {
  const file = join(evalRoot, 'slices', planDirectory(suite.name, values.slices, values['slice-style']), `${task.id}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const plan = await planSlices({ task, suiteDir, model: values.slices, style: values['slice-style'], baseUrl: values.ollama });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`);
  return plan;
}

const meta = {
  label: values.label, notes: values.notes ?? null,
  suite: { name: suite.name, version: suite.version, digest, tasks: tasks.map((task) => task.id), skipped, protocolCases: cases.length },
  harness: { commit: sh('git', ['-C', evalRoot, 'rev-parse', 'HEAD']), dirty: Boolean(sh('git', ['-C', evalRoot, 'status', '--porcelain', '--', 'evals', 'src', 'openhands-tools'])) },
  environment: { ollama: sh('ollama', ['--version'])?.split('\n').pop() ?? null, memoryGB: Math.round(os.totalmem() / 2 ** 30), platform: `${os.platform()} ${os.arch()} ${os.release()}`, node: process.version, cpu: os.cpus()[0]?.model ?? null },
  settings: { repeats, protocolRepeats, maxTurns: suite.defaults.maxTurns, contextTokens: Number(process.env.OLLAMA_CONTEXT_LENGTH ?? 65536), outputTokens: 8000, sampling: 'model default (no override)', defectReview: defectReview ? defaultDefectModel : null, context: values.context ?? null, thinking: values.thinking ?? 'model default', defectFixer: values['defect-fixer'] ?? null, checks: !values['no-checks'], retryWriter, retryAttempts: retryWriter ? Number(values['retry-attempts']) : null, provider: values.provider },
  models: models.map((name) => ({ name: claudeCode ? `claude-code/${name}` : name, id: installed.get(name).id, size: installed.get(name).size })),
};
const run = openRun({ label: values.label, meta });
console.log(`run ${run.runId}: ${models.length} model(s), ${tasks.length} task(s) x ${repeats}, ${values['skip-protocol'] ? 'no' : cases.length + ' x ' + protocolRepeats} protocol samples`);

for (const model of models) {
  console.log(`\n== ${model}`);
  if (!values['skip-protocol']) {
    for (const testCase of cases) {
      let passed = 0;
      for (let repeat = 1; repeat <= protocolRepeats; repeat += 1) {
        const result = await runCase({ baseUrl: values.ollama, model, tools, testCase });
        run.appendProtocol({ kind: 'protocol', model, case: testCase.id, repeat, ...result });
        if (result.pass) passed += 1;
      }
      console.log(`  protocol ${testCase.id.padEnd(26)} ${passed}/${protocolRepeats}`);
    }
  }
  if (!values['skip-tasks']) {
    for (const task of tasks) {
      for (let repeat = 1; repeat <= repeats; repeat += 1) {
        const planned = values.slices ? await slicesFor(task) : null;
        const written = values.acceptance ? acceptanceFor(task) : null;
        const bounded = values['max-turns'] ? { ...task, maxTurns: Number(values['max-turns']), timeLimitSeconds: (task.timeLimitSeconds ?? 1500) * Number(values['max-turns']) / (task.maxTurns ?? 120) } : task;
        const attempt = () => planned ? runSliced({ task, suiteDir, suite, model, repeat, plan: planned, written, tools: Boolean(values.tools), toolOptions: values.tools === 'tags' ? { coverage: false, mutation: false } : {}, ledger: ledgerFor(task), finalRounds: Number(values['final-rounds'] ?? 2), finalTurns: Number(values['final-turns'] ?? 100), baseUrl: values.ollama, turnsPerSlice: Number(values['max-turns'] ?? 80), log: (entry) => console.log(entry.gate ? `    final check ${entry.gate}: ${entry.problems} problem(s) ${JSON.stringify({ covered: entry.covered, uncovered: entry.uncovered, mutants: entry.mutants, survived: entry.survived })}` : `    slice ${entry.slice}/${entry.of} turns ${entry.turns} ${entry.endReason}${entry.retry ? ' (redone after a broken build)' : ''}`) }) : claudeCode ? runClaudeCodeTask({ task, suiteDir, model, repeat, checks: !values['no-checks'] }) : runAgentTask({ checks: !values['no-checks'], task: written && !planned ? withAcceptance(bounded, written) : bounded, suiteDir, suite, model, repeat, baseUrl: values.ollama, defectReview, fixer, context: contextFor(task.id), reasoningEffort: values.thinking ?? null, hosted, log: console.log });
        const record = retryWriter ? await runWithRetries({ attempt, maximumAttempts: Number(values['retry-attempts']), accepts: (written, patch) => testAccepts({ task, suiteDir, written, patch }),
          write: () => writeStoryTest({ task, suiteDir, model: retryWriter, key: process.env.DIGITALOCEAN_MODEL_ACCESS_KEY }) }) : await attempt();
        run.appendTask(suite.graded === false ? { ...record, ungraded: true } : record);
        console.log(`  task ${task.id.padEnd(26)} #${repeat} score ${record.score.toFixed(2)} ${record.success ? 'ok  ' : 'FAIL'} turns ${record.turns} ${record.endReason} ${record.seconds}s${record.reviews ? ` | before review ${record.beforeReview.success ? 'ok' : 'FAIL'}, sent back ${record.reviews.length}` : ''}${record.fixer ? ` | fixer ${record.kept.success ? 'ok' : 'FAIL'}${record.fixer.checksPassed ? '' : ' (dropped: checks failed)'} ${record.fixer.turns} turns ${record.fixer.tokens.prompt + record.fixer.tokens.completion} tokens` : ''}${hosted ? ` | tokens in ${record.tokens.prompt} out ${record.tokens.completion}` : ''}${claudeCode ? ` | tokens in ${record.tokens.prompt} out ${record.tokens.completion} cost $${record.costUsd?.toFixed(2) ?? '?'}${record.error ? ` ${record.error}` : ''}` : ''}${record.retry ? ` | first attempt ${record.first.components.hidden === 1 ? 'right' : 'wrong'}, delivered #${record.retry.delivered + 1} of ${record.retry.attempts.length} ${record.retry.usableTest ? (record.retry.passedTest ? '(passed its test)' : '(none passed the test)') : '(no usable test)'} ${record.components.hidden === 1 ? 'right' : 'wrong'}` : ''}`);
      }
    }
  }
  if (!hosted && !claudeCode) sh('ollama', ['stop', model]);
}
const report = run.finalize({ gate: suite.gate });
console.log(`\nretained in ${run.dir}`);
for (const entry of report.models) console.log(`${entry.model.padEnd(28)} gate ${entry.clearsGate ? 'pass' : 'FAIL'}  ${entry.overall ? `mean ${entry.overall.mean} sd ${entry.overall.sd} risk-adjusted ${entry.overall.riskAdjusted} reliable ${entry.overall.reliableTasks}/${entry.overall.tasks}` : '(protocol only)'}`);
if (defectReview) console.log(`defect review: ${reviewUsage.calls} calls, ${reviewUsage.failed} failed, ${reviewUsage.inputTokens} tokens in, ${reviewUsage.outputTokens} out`);
