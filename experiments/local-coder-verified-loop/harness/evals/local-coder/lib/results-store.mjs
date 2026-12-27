import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { aggregate, aggregateProtocol, clearsProtocolGate } from './stats.mjs';
import { evalRoot } from './workspace.mjs';

export const resultsRoot = join(evalRoot, 'results');
export const schemaVersion = 1;

const stamp = (date) => date.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
export const safeName = (text) => String(text).replace(/[^A-Za-z0-9._-]+/g, '_');

/**
 * One eval run as a directory that is committed to the repository: run.json (what was run, on what, with which settings), runs.jsonl
 * (one record per model, task and repeat), protocol.jsonl (one per model, case and repeat), patches/ (what each run wrote) and
 * report.json (the aggregates and the gate), plus an entry in results/index.json that the dashboard reads.
 */
export function openRun({ root = resultsRoot, label, meta, now = new Date() }) {
  const runId = `${stamp(now)}-${safeName(label)}`;
  const dir = join(root, runId);
  mkdirSync(join(dir, 'patches'), { recursive: true });
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify({ schemaVersion, runId, startedAt: now.toISOString(), status: 'running', ...meta }, null, 2)}\n`);
  return {
    runId, dir,
    appendTask(record) {
      const { patch, ...rest } = record;
      const patchFile = patch ? `patches/${safeName(`${record.model}__${record.task}__${record.repeat}`)}.patch` : null;
      if (patchFile) writeFileSync(join(dir, patchFile), patch);
      appendFileSync(join(dir, 'runs.jsonl'), `${JSON.stringify({ ...rest, patchFile })}\n`);
    },
    appendProtocol(record) { appendFileSync(join(dir, 'protocol.jsonl'), `${JSON.stringify(record)}\n`); },
    finalize({ gate, finishedAt = new Date() }) { return finalizeRun({ root, dir, gate, finishedAt }); },
  };
}

/**
 * Writes report.json and closes run.json for a run directory. Used when a run ends normally, and to close one that was stopped
 * early: pass status "partial" and a note, so the retained record says it did not finish rather than looking complete.
 */
export function finalizeRun({ root = resultsRoot, dir, gate, status = 'complete', note = null, finishedAt = new Date() }) {
  const runs = readJsonl(join(dir, 'runs.jsonl'));
  const protocol = readJsonl(join(dir, 'protocol.jsonl'));
  const protocolByModel = aggregateProtocol(protocol);
  const models = aggregate(runs).map((entry) => ({ ...entry, protocol: protocolByModel[entry.model] ?? null, clearsGate: clearsProtocolGate(protocolByModel[entry.model], gate) }));
  for (const model of Object.keys(protocolByModel)) if (!models.some((entry) => entry.model === model)) models.push({ model, tasks: {}, families: {}, overall: null, protocol: protocolByModel[model], clearsGate: clearsProtocolGate(protocolByModel[model], gate) });
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  const report = { schemaVersion, runId: run.runId, gate, status, models };
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify({ ...run, status, ...(note ? { notes: [run.notes, note].filter(Boolean).join(' ') } : {}), finishedAt: finishedAt.toISOString() }, null, 2)}\n`);
  updateIndex(root);
  return report;
}

export function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** results/index.json: every run's identity and headline, newest first, rebuilt from the run directories so it can never drift. */
export function updateIndex(root = resultsRoot) {
  const runs = listRunDirectories(root).map((name) => {
    const run = JSON.parse(readFileSync(join(root, name, 'run.json'), 'utf8'));
    const report = existsSync(join(root, name, 'report.json')) ? JSON.parse(readFileSync(join(root, name, 'report.json'), 'utf8')) : null;
    const ranked = (report?.models ?? []).filter((model) => model.overall).sort((a, b) => b.overall.riskAdjusted - a.overall.riskAdjusted);
    return { runId: run.runId, startedAt: run.startedAt, finishedAt: run.finishedAt ?? null, status: run.status, label: run.label ?? null, notes: run.notes ?? null, suite: run.suite ?? null,
      models: (run.models ?? []).map((model) => model.name), repeats: run.settings?.repeats ?? null,
      leader: ranked[0] ? { model: ranked[0].model, riskAdjusted: ranked[0].overall.riskAdjusted, clearsGate: ranked[0].clearsGate } : null };
  }).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  writeFileSync(join(root, 'index.json'), `${JSON.stringify({ schemaVersion, runs }, null, 2)}\n`);
  return runs;
}

export function listRunDirectories(root = resultsRoot) {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => existsSync(join(root, name, 'run.json'))).sort();
}

export function loadRun(dir) {
  return {
    run: JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')),
    report: existsSync(join(dir, 'report.json')) ? JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) : null,
    runs: readJsonl(join(dir, 'runs.jsonl')), protocol: readJsonl(join(dir, 'protocol.jsonl')),
  };
}
