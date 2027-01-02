#!/usr/bin/env node
// Applies the decision rule in README.md to a retained run:  node evals/local-coder/compare.mjs [runId] [--baseline qwen3-coder:30b]
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { listRunDirectories, loadRun, resultsRoot } from './lib/results-store.mjs';
import { aggregate, aggregateProtocol, clearsProtocolGate } from './lib/stats.mjs';

export const rule = { switchMargin: 0.05, tieBand: 0.03, familyFloor: 0.4 };

/**
 * 1. Eligible: clears the protocol gate and has every family above the floor (a model that cannot do Go, say, is not a candidate).
 * 2. Rank eligible models by risk-adjusted score (mean minus one SD); within the tie band, more reliable tasks, then faster.
 * 3. Replace the baseline only when the leader beats its risk-adjusted score by the switch margin; otherwise keep it.
 * If nothing is eligible the answer is "no candidate": say why, do not pick the least bad.
 */
export function decide(report, { baseline, ...overrides } = {}) {
  const { switchMargin, tieBand, familyFloor } = { ...rule, ...overrides };
  const rows = report.models.map((entry) => {
    const weakFamilies = Object.entries(entry.families ?? {}).filter(([, family]) => family.riskAdjusted < familyFloor).map(([name]) => name);
    const reasons = [];
    if (!entry.clearsGate) reasons.push('fails the protocol gate');
    if (!entry.overall) reasons.push('no task results');
    if (weakFamilies.length) reasons.push(`below the family floor: ${weakFamilies.join(', ')}`);
    return { ...entry, eligible: reasons.length === 0, reasons };
  });
  const eligible = rows.filter((row) => row.eligible).sort((a, b) => b.overall.riskAdjusted - a.overall.riskAdjusted
    || b.overall.reliableTasks - a.overall.reliableTasks || a.overall.seconds - b.overall.seconds);
  if (eligible.length > 1 && eligible[0].overall.riskAdjusted - eligible[1].overall.riskAdjusted < tieBand) {
    eligible.sort((a, b) => (Math.abs(a.overall.riskAdjusted - eligible[0].overall.riskAdjusted) < tieBand && Math.abs(b.overall.riskAdjusted - eligible[0].overall.riskAdjusted) < tieBand)
      ? b.overall.reliableTasks - a.overall.reliableTasks || a.overall.seconds - b.overall.seconds : b.overall.riskAdjusted - a.overall.riskAdjusted);
  }
  const incumbent = rows.find((row) => row.model === baseline) ?? null;
  const leader = eligible[0] ?? null;
  let verdict;
  if (!leader) verdict = { action: 'no-candidate', model: null, why: 'no model clears the gate and the family floor' };
  else if (!incumbent || leader.model === baseline) verdict = { action: leader.model === baseline ? 'keep' : 'adopt', model: leader.model, why: leader.model === baseline ? 'the baseline leads' : 'no baseline to compare with' };
  else if (!incumbent.eligible || leader.overall.riskAdjusted - (incumbent.overall?.riskAdjusted ?? 0) >= switchMargin) verdict = { action: 'switch', model: leader.model, why: incumbent.eligible ? `beats the baseline by ${(leader.overall.riskAdjusted - incumbent.overall.riskAdjusted).toFixed(3)} (margin ${switchMargin})` : `the baseline is not eligible (${incumbent.reasons.join('; ')})` };
  else verdict = { action: 'keep', model: baseline, why: `the leader (${leader.model}) is ahead by only ${(leader.overall.riskAdjusted - incumbent.overall.riskAdjusted).toFixed(3)}, under the margin ${switchMargin}` };
  return { rows, verdict };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { baseline: { type: 'string', default: 'qwen3-coder:30b' } } });
  // Several run ids (comma-separated or as separate arguments) are pooled, so one model's easy-task run and its hard-task run become
  // one row. Runs of different suite versions mix on purpose (the suite only grows); each run folder keeps what was measured when.
  const runIds = positionals.length ? positionals.flatMap((id) => id.split(',')) : [listRunDirectories(resultsRoot).filter((name) => loadRun(join(resultsRoot, name)).run.status === 'complete').at(-1)].filter(Boolean);
  if (!runIds.length) { console.error('no completed run retained yet'); process.exit(1); }
  const loaded = runIds.map((id) => loadRun(join(resultsRoot, id)));
  const runId = runIds.join(' + ');
  const run = loaded[0].run;
  const gate = loaded[0].report?.gate ?? { minimumPassRate: 0.9, maximumServerErrorRate: 0.02 };
  const protocolByModel = aggregateProtocol(loaded.flatMap((entry) => entry.protocol));
  const report = { models: aggregate(loaded.flatMap((entry) => entry.runs)).map((entry) => ({ ...entry, protocol: protocolByModel[entry.model] ?? null, clearsGate: clearsProtocolGate(protocolByModel[entry.model], gate) })) };
  const { rows, verdict } = decide(report, { baseline: values.baseline });
  console.log(`${runId}  (${runIds.length} run(s) pooled)\n`);
  console.log('model'.padEnd(28), 'gate  risk-adj  mean   sd    reliable  weakest family');
  for (const row of rows.sort((a, b) => (b.overall?.riskAdjusted ?? -1) - (a.overall?.riskAdjusted ?? -1))) {
    const weakest = Object.entries(row.families ?? {}).sort((a, b) => a[1].riskAdjusted - b[1].riskAdjusted)[0];
    console.log(row.model.padEnd(28), (row.clearsGate ? 'pass' : 'FAIL').padEnd(5), String(row.overall?.riskAdjusted ?? '-').padEnd(9), String(row.overall?.mean ?? '-').padEnd(6), String(row.overall?.sd ?? '-').padEnd(5),
      `${row.overall?.reliableTasks ?? '-'}/${row.overall?.tasks ?? '-'}`.padEnd(9), weakest ? `${weakest[0]} ${weakest[1].riskAdjusted}` : '-', row.eligible ? '' : `  [${row.reasons.join('; ')}]`);
  }
  console.log(`\nverdict: ${verdict.action}${verdict.model ? ` ${verdict.model}` : ''} — ${verdict.why}`);
}
