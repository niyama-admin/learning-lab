import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { addedLines, chooseMutants, coverageOfAdded, deterministicGate, ledgerNote, mutate, newTestNames, parseProfile, restore, snapshot, tagProblems, taggedRequirements } from '../evals/local-coder/lib/deterministic-tools.mjs';
import { toolEnvironment } from '../evals/local-coder/lib/workspace.mjs';

const ledger = { requirements: [{ id: 'R1', text: 'a rejected pair stays unmatched' }, { id: 'R2', text: 'unknown mode leaves the heuristic alone' }] };

function fixture() {
  const project = mkdtempSync(join(tmpdir(), 'acp-tools-test-'));
  const git = (...args) => execFileSync('git', ['-C', project, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(project, 'go.mod'), 'module example.com/m\n\ngo 1.21\n');
  mkdirSync(join(project, 'pair'));
  writeFileSync(join(project, 'pair', 'base.go'), 'package pair\n\nfunc Base() int { return 1 }\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  return { project, git };
}

const source = `package pair

// Match says whether two amounts pair up.
func Match(a, b int, rejected bool) bool {
	if rejected {
		return false
	}
	if a == b {
		return true
	}
	return false
}

func Unused(a int) int {
	if a > 10 {
		return a - 10
	}
	return a
}
`;
const weakTest = `package pair

import "testing"

// covers R1
func TestMatchRejected(t *testing.T) {
	if Match(1, 1, true) {
		t.Fatal("rejected pair matched")
	}
}
`;
const strongTest = `${weakTest}\nfunc TestMatchEqual(t *testing.T) {\n\tif !Match(2, 2, false) || Match(2, 3, false) {\n\t\tt.Fatal("equal amounts must match and unequal must not")\n\t}\n}\n`;

test('added lines carry their line numbers and tags are read from test files only', () => {
  const { project } = fixture();
  try {
    writeFileSync(join(project, 'pair', 'match.go'), source);
    writeFileSync(join(project, 'pair', 'match_test.go'), weakTest);
    const added = addedLines(project);
    assert.equal(added['pair/match.go'][0].line, 1);
    assert.equal(added['pair/match.go'].find(({ text }) => text.includes('func Match')).line, 4);
    assert.deepEqual([...taggedRequirements(added)], ['R1']);
    assert.deepEqual(newTestNames(added), ['TestMatchRejected']);
    const problems = tagProblems({ added, ledger, covers: ['R1', 'R2'] });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /Requirement R2 \(unknown mode leaves the heuristic alone\) has no test tagged `\/\/ covers R2`/);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test('mutate flips one condition and leaves comments, strings and plain lines alone', () => {
  assert.equal(mutate('\tif a == b {'), '\tif a != b {');
  assert.equal(mutate('\treturn true'), '\treturn false');
  assert.equal(mutate('\tx := a && b'), '\tx := a || b');
  assert.equal(mutate('\t// if a == b'), null);
  assert.equal(mutate('\tname := "a == b"'), null);
  assert.equal(mutate('\tx := 1'), null);
});

test('the cover profile maps to added lines and chooseMutants spreads over files', () => {
  const blocks = parseProfile('example.com/m/pair/match.go:5.20,7.3 1 1\nexample.com/m/pair/match.go:14.18,16.3 1 0\n');
  const added = { 'pair/match.go': [{ line: 6, text: '\t\treturn false' }, { line: 15, text: '\t\treturn a - 10' }, { line: 20, text: '// note' }] };
  const result = coverageOfAdded({ blocks, added, moduleDir: '.' });
  assert.deepEqual(result.covered, { 'pair/match.go': [6] });
  assert.deepEqual(result.uncovered, { 'pair/match.go': [15] });
  const two = chooseMutants({ added: { 'a.go': [{ line: 1, text: 'if x == y {' }], 'b.go': [{ line: 1, text: 'if x < y {' }] }, covered: { 'a.go': [1], 'b.go': [1] }, limit: 2 });
  assert.deepEqual(two.map(({ file }) => file), ['a.go', 'b.go']);
});

test('the gate flags a missing tag and uncovered code; a test that runs code but asserts nothing leaves conditions standing; a strong test clears them', () => {
  const { project } = fixture();
  const env = toolEnvironment();
  try {
    writeFileSync(join(project, 'pair', 'match.go'), source);
    writeFileSync(join(project, 'pair', 'match_test.go'), weakTest);
    const weak = deterministicGate({ project, env, moduleDir: '.', ledger, covers: ['R1', 'R2'], options: { mutants: 6 } });
    const text = weak.problems.join('\n');
    assert.match(text, /Requirement R2 \(unknown mode leaves the heuristic alone\) has no test tagged `\/\/ covers R2`/);
    assert.match(text, /No test runs these lines you added: pair\/match.go lines 8-11, 15-18/);
    assert.doesNotMatch(text, /Requirement R1/);
    // Runs Match on every branch but asserts nothing about the answer.
    const running = `${weakTest}\nfunc TestMatchRuns(t *testing.T) {\n\t_ = Match(2, 2, false)\n\t_ = Match(2, 3, false)\n\t_ = Unused(11)\n\t_ = Unused(1)\n}\n`;
    writeFileSync(join(project, 'pair', 'match_test.go'), running);
    const runs = deterministicGate({ project, env, moduleDir: '.', ledger, covers: ['R1'], options: { mutants: 8 } });
    const survived = runs.problems.join('\n');
    assert.match(survived, /Changing pair\/match.go line 8 from `if a == b {` to `if a != b {` makes none of your new tests fail/);
    assert.ok(runs.detail.survived >= 1);
    assert.doesNotMatch(survived, /No test runs these lines/);
    writeFileSync(join(project, 'pair', 'match_test.go'), `${strongTest}\nfunc TestUnused(t *testing.T) {\n\tif Unused(11) != 1 || Unused(1) != 1 {\n\t\tt.Fatal("unused")\n\t}\n}\n`);
    const strong = deterministicGate({ project, env, moduleDir: '.', ledger, covers: ['R1'], options: { mutants: 8 } });
    assert.doesNotMatch(strong.problems.join('\n'), /line 8 from/);
    assert.equal(readFileSync(join(project, 'pair', 'match.go'), 'utf8'), source, 'the source is restored after mutation');
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test('restore throws away a broken slice and keeps the checkpoint', () => {
  const { project } = fixture();
  try {
    writeFileSync(join(project, 'pair', 'match.go'), source);
    const saved = snapshot(project);
    writeFileSync(join(project, 'pair', 'match.go'), 'package pair\nfunc broken(');
    writeFileSync(join(project, 'pair', 'extra.go'), 'package pair\n');
    writeFileSync(join(project, 'pair', 'base.go'), 'package pair\nfunc Base() int { return 2 }\n');
    restore(project, saved);
    assert.equal(readFileSync(join(project, 'pair', 'match.go'), 'utf8'), source);
    assert.equal(readFileSync(join(project, 'pair', 'base.go'), 'utf8'), 'package pair\n\nfunc Base() int { return 1 }\n');
    assert.throws(() => readFileSync(join(project, 'pair', 'extra.go')));
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test('the ledger note lists only the slice rules and the tagging rule', () => {
  const note = ledgerNote(ledger, ['R2']);
  assert.match(note, /- R2: unknown mode leaves the heuristic alone/);
  assert.doesNotMatch(note, /- R1:/);
  assert.match(note, /`\/\/ covers R1`/);
  assert.equal(ledgerNote(ledger, []), '');
});

test('a ledger needs quotes that are in the story and a covering slice for every rule', async () => {
  const { ledgerProblems, ledgerPrompt } = await import('../evals/local-coder/write-ledger.mjs');
  const { gateFinishTask, sliceTask } = await import('../evals/local-coder/lib/slice-run.mjs');
  const task = { id: 't', title: 'Pair', brief: 'A rejected pair stays unmatched. An unknown mode leaves the heuristic alone. Totals include the card.', acceptanceCriteria: ['The list shows candidates'], ownedPaths: ['a.go'], validation: [] };
  const slices = [{ title: 'one', instructions: 'x', files: ['a.go'], doneWhen: ['d'] }, { title: 'two', instructions: 'y', files: ['a.go'], doneWhen: ['d'] }];
  const good = { requirements: [{ id: 'R1', text: 'rejected pair stays unmatched', quote: 'A rejected pair stays unmatched' }, { id: 'R2', text: 'unknown mode leaves heuristic', quote: 'unknown mode leaves the heuristic alone' }, { id: 'R3', text: 'totals include the card', quote: 'Totals include the card' }], covers: [['R1', 'R2'], ['R3']] };
  assert.deepEqual(ledgerProblems(task, slices, good), []);
  const invented = { ...good, requirements: good.requirements.map((item) => (item.id === 'R3' ? { ...item, quote: 'Totals are rounded to the nearest rupee' } : item)) };
  assert.match(ledgerProblems(task, slices, invented).join(), /R3: quote is not a phrase copied from the story/);
  assert.match(ledgerProblems(task, slices, { ...good, covers: [['R1', 'R2'], []] }).join(), /R3 is in no slice's covers/);
  assert.match(ledgerProblems(task, slices, { ...good, covers: [['R1']] }).join(), /exactly 2 lists/);
  assert.match(ledgerPrompt(task, slices), /1\. one \(files: a.go\)/);
  const withLedger = sliceTask(task, slices, 0, { maxTurns: 80, ledger: good, covers: ['R1', 'R2'], gate: () => ({ problems: [] }) });
  assert.match(withLedger.brief, /- R1: rejected pair stays unmatched/);
  assert.equal(typeof withLedger.gate, 'function');
  assert.equal(sliceTask(task, slices, 1, { maxTurns: 80 }).gate, undefined);
  assert.equal(gateFinishTask(task, ['x'], good, { maxTurns: 200 }).timeLimitSeconds, 8000);
  assert.equal(gateFinishTask(task, ['x'], good, { maxTurns: 100 }).timeLimitSeconds, 3600);
  assert.match(gateFinishTask(task, ['No test runs these lines'], good, { maxTurns: 100 }).brief, /Automatic checks of the finished change found the problems below[\s\S]*- No test runs these lines[\s\S]*- R3: totals include the card/);
});
