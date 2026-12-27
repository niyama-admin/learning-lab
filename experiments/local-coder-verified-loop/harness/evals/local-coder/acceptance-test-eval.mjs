#!/usr/bin/env node
// Scores the test-first writer on the suite's UI tasks. The writer sees only the unimplemented code; its test is then run against the
// reference solution (it should pass: a failure is a false alarm that would block good work) and against the placeholder solution (it
// should fail, or the wiring check should: a catch). Usage: node evals/local-coder/acceptance-test-eval.mjs [--models a,b] [--repeats 3]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createAcceptanceTestWriter, wiringProblems } from '../../src/runtime/local-acceptance-test.mjs';
import { OllamaModelGateway } from '../../src/runtime/ollama-model-gateway.mjs';
import { loadSuite } from './lib/suite.mjs';
import { evalRoot, overlay, prepareWorkspace, toolEnvironment } from './lib/workspace.mjs';

const option = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? fallback : process.argv[at + 1]; };
const models = option('models', 'qwen3.6:35b-ctx256k,qwen3-coder:30b').split(',');
const repeats = Number(option('repeats', '3'));
const only = option('tasks', null)?.split(',') ?? null;

export function directoryWorkspace(project) {
  const at = (path) => join(project, path);
  return {
    read: async (path) => (existsSync(at(path)) && statSync(at(path)).isFile() ? readFileSync(at(path), 'utf8') : null),
    write: async (path, text) => { mkdirSync(dirname(at(path)), { recursive: true }); writeFileSync(at(path), text); },
    remove: async (path) => rmSync(at(path), { force: true }),
    run: async (workingDirectory, executable, args) => {
      try { return { passed: true, output: execFileSync(executable, args, { cwd: at(workingDirectory), env: toolEnvironment(), encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] }) }; }
      catch (error) { return { passed: false, output: `${error.stdout ?? ''}${error.stderr ?? ''}` }; }
    },
  };
}

const sourceFiles = (project, dir = '') => readdirSync(join(project, dir), { withFileTypes: true }).flatMap((entry) => {
  const path = dir ? `${dir}/${entry.name}` : entry.name;
  if (['node_modules', '.git'].includes(entry.name)) return [];
  return entry.isDirectory() ? sourceFiles(project, path) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
});

const { suiteDir, tasks, digest } = loadSuite(option('suite', 'generic'), { only });
const gateway = new OllamaModelGateway({ baseUrl: process.env.LOCAL_OLLAMA_URL ?? 'http://127.0.0.1:11434', contextTokens: 262_144 });
const runId = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).replace('T', '-')}-acceptance-tests`;
const records = [];
const outputDir = join(evalRoot, 'results-acceptance');
mkdirSync(outputDir, { recursive: true });
for (const model of models) {
  const write = createAcceptanceTestWriter({ gateway });
  for (const task of tasks.filter(({ language }) => ['typescript', 'javascript'].includes(language))) {
    for (let repeat = 1; repeat <= repeats; repeat += 1) {
      const started = Date.now();
      const base = prepareWorkspace({ suiteDir, task });
      const record = { model, task: task.id, repeat, written: false };
      try {
        const files = {};
        for (const path of sourceFiles(base.project)) files[path] = readFileSync(join(base.project, path), 'utf8');
        const test = await write({ model, brief: task.brief, acceptanceCriteria: task.acceptanceCriteria, writePaths: task.ownedPaths, files, workspace: directoryWorkspace(base.project), commands: task.validation });
        if (test) {
          Object.assign(record, { written: true, attempts: test.attempts, path: test.path, functions: test.functions, test: test.content });
          for (const [kind, key] of [['reference', 'passesReference'], ['stub', 'catchesStub']]) {
            const answered = prepareWorkspace({ suiteDir, task });
            try {
              overlay(answered.project, join(suiteDir, 'tasks', task.id, kind));
              const workspace = directoryWorkspace(answered.project);
              await workspace.write(test.path, test.content);
              const ran = await workspace.run('.', 'node', ['--test', '--test-reporter=tap', test.path]);
              const unwired = await wiringProblems({ functions: test.functions, read: workspace.read });
              record[key] = kind === 'reference' ? ran.passed && !unwired.length : !ran.passed || unwired.length > 0;
              if (kind === 'reference' && !record[key]) record.falseAlarm = (unwired[0] ?? ran.output.slice(0, 1_500));
            } finally { answered.cleanup(); }
          }
        }
      } finally { base.cleanup(); }
      record.seconds = Math.round((Date.now() - started) / 1000);
      records.push(record);
      writeFileSync(join(outputDir, `${runId}.json`), JSON.stringify({ runId, suiteDigest: digest, repeats, records }, null, 2));
      console.log(`${model.padEnd(22)} ${task.id.padEnd(22)} #${repeat} ${record.written ? `passes-reference=${record.passesReference} catches-stub=${record.catchesStub}` : 'no usable test'} ${record.seconds}s`);
    }
  }
}
for (const model of models) {
  const mine = records.filter((record) => record.model === model);
  const written = mine.filter((record) => record.written);
  const good = written.filter((record) => record.passesReference && record.catchesStub);
  console.log(`SUMMARY ${model}: usable test ${written.length}/${mine.length}; passes the reference ${written.filter((r) => r.passesReference).length}/${written.length}; catches the stub ${written.filter((r) => r.catchesStub).length}/${written.length}; both ${good.length}/${mine.length}`);
}
