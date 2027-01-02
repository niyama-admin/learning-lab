#!/usr/bin/env node
// A requirement ledger for each story: the rules the story states, each with the phrase that states it, and which slice of the plan owns each.
// A frontier model reads the story and the plan once; the checks below are deterministic, so a made-up rule (a quote that is not in the story) is refused.
// Usage: node write-ledger.mjs --suite <name> --planner <model> [--tasks a,b] [--model claude-sonnet-5-5]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';

import { claudeCall } from './lib/claude-call.mjs';
import { planDirectory, planSlices } from './lib/slice-run.mjs';
import { loadSuite } from './lib/suite.mjs';
import { evalRoot } from './lib/workspace.mjs';

const normal = (text) => String(text).toLowerCase().replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();

export function ledgerPrompt(task, slices) {
  return [
    'List the rules this story states, and say which slice of the plan implements each, so that none is forgotten while the code is written slice by slice.',
    '', 'Rules for the list:',
    '- 5 to 15 requirements. Each is ONE checkable rule the story states: a behaviour, an edge case, a refusal, a name or format, or something existing that must keep working.',
    '- "text" is one sentence, at most 160 characters, saying what must be true. "quote" is a phrase copied exactly from the story (brief or acceptance criteria), at least 8 characters, that states it. Do not invent rules the story does not state.',
    '- "covers" has one list per slice, in the order of the slices: the ids of the requirements that slice implements and must test. Every requirement is in at least one list. A slice may cover none.',
    '', 'Reply with JSON and nothing else: {"requirements":[{"id":"R1","text":"...","quote":"..."}],"covers":[["R1"],["R2","R3"]]}',
    '', `# Story: ${task.title}`, '', task.brief, '', '# Acceptance criteria', ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    '', '# The plan, slice by slice', ...slices.map((slice, index) => `${index + 1}. ${slice.title} (files: ${slice.files.join(', ')})\n   ${slice.instructions}`),
  ].join('\n');
}

export function ledgerProblems(task, slices, ledger) {
  const requirements = ledger?.requirements;
  const covers = ledger?.covers;
  if (!Array.isArray(requirements) || requirements.length < 3 || requirements.length > 20) return ['give 5 to 15 requirements'];
  if (!Array.isArray(covers) || covers.length !== slices.length || covers.some((list) => !Array.isArray(list))) return [`covers needs exactly ${slices.length} lists, one per slice`];
  const source = normal([task.brief, ...task.acceptanceCriteria].join('\n'));
  const problems = [];
  const ids = new Set();
  for (const item of requirements) {
    if (!/^R\d+$/.test(item?.id ?? '') || ids.has(item.id)) problems.push(`requirement ids must be unique R1, R2, ...: ${item?.id}`);
    ids.add(item?.id);
    if (typeof item?.text !== 'string' || !item.text || item.text.length > 200) problems.push(`${item?.id}: text must be one sentence of at most 160 characters`);
    if (typeof item?.quote !== 'string' || normal(item.quote).length < 8 || !source.includes(normal(item.quote))) problems.push(`${item?.id}: quote is not a phrase copied from the story`);
  }
  const used = new Set(covers.flat());
  for (const id of used) if (!ids.has(id)) problems.push(`covers names ${id}, which is not a requirement`);
  for (const id of ids) if (!used.has(id)) problems.push(`${id} is in no slice's covers`);
  return problems;
}

export async function writeLedger({ task, slices, model = 'claude-sonnet-5-5', attempts = 3, ask = claudeCall }) {
  let feedback = '';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const reply = await ask({ model, prompt: ledgerPrompt(task, slices) + feedback });
    let ledger = null;
    try { ledger = JSON.parse(reply.text.slice(reply.text.indexOf('{'), reply.text.lastIndexOf('}') + 1)); } catch { /* not JSON */ }
    const problems = ledgerProblems(task, slices, ledger);
    if (!problems.length) return { ...ledger, writer: model, attempts: attempt };
    feedback = `\n\nYour last answer was not usable: ${problems.join('; ')}.`;
  }
  throw new Error(`no_usable_ledger:${task.id}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { suite: { type: 'string' }, planner: { type: 'string', default: 'claude-sonnet-5-5' }, tasks: { type: 'string' }, model: { type: 'string', default: 'claude-sonnet-5-5' } } });
  const { suite, suiteDir, tasks } = loadSuite(values.suite, { only: values.tasks?.split(',') ?? null });
  for (const task of tasks) {
    const file = join(evalRoot, 'ledgers', suite.name, `${task.id}.json`);
    if (existsSync(file)) { console.log(`have ${task.id}`); continue; }
    // The plan is the one the eval will use; if it has not been made yet it is made now, the same way, and kept.
    const planFile = join(evalRoot, 'slices', planDirectory(suite.name, values.planner), `${task.id}.json`);
    let plan;
    if (existsSync(planFile)) plan = JSON.parse(readFileSync(planFile, 'utf8'));
    else {
      plan = await planSlices({ task, suiteDir, model: values.planner });
      mkdirSync(dirname(planFile), { recursive: true });
      writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`);
    }
    const ledger = await writeLedger({ task, slices: plan.slices, model: values.model });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`);
    console.log(`wrote ${task.id}: ${ledger.requirements.length} requirements over ${ledger.covers.length} slices (attempt ${ledger.attempts})`);
  }
}
