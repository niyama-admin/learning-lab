// Deterministic checks that hold what a small model forgets over a long change (stage 1, 6 and 8 of the stage breakdown). None of them asks a model:
//   - requirement tags: every rule the plan assigns to a slice must have a test tagged `// covers R3`;
//   - added-line coverage: lines the slice added that no test runs are listed;
//   - mutation check: a condition on an added, covered line is flipped; if no new test fails, the tests do not depend on it;
//   - checkpoint and restore, so a slice that ends with a broken build is thrown away instead of carried into the next one.
// Go only for coverage and mutation; the tag check also reads TypeScript test files.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

const isTestFile = (path) => /_test\.go$|\.test\.[jt]sx?$/.test(path);
const isGoTest = (path) => /_test\.go$/.test(path);
const isGoSource = (path) => /\.go$/.test(path) && !isGoTest(path) && !/generated|\.pb\.go$/.test(path);

/** The lines the workspace has added so far, with their line numbers, by file. */
export function addedLines(project) {
  spawnSync('git', ['-C', project, 'add', '--intent-to-add', '--all'], { encoding: 'utf8' });
  const out = spawnSync('git', ['-C', project, 'diff', '-U0', '--no-color'], { encoding: 'utf8', maxBuffer: 1 << 27 }).stdout ?? '';
  const byFile = {};
  let file = null;
  let line = 0;
  for (const text of out.split('\n')) {
    const header = /^\+\+\+ b\/(.+)$/.exec(text);
    if (header) { file = header[1]; byFile[file] = []; continue; }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (!file || text.startsWith('---') || text.startsWith('diff ') || text.startsWith('index ')) continue;
    if (text.startsWith('+')) { byFile[file].push({ line, text: text.slice(1) }); line += 1; }
  }
  return byFile;
}

/** Requirement ids a test file claims with a comment such as `// covers R2, R3`. */
export function taggedRequirements(added) {
  const tagged = new Set();
  for (const [file, lines] of Object.entries(added)) {
    if (!isTestFile(file)) continue;
    for (const { text } of lines) for (const match of text.matchAll(/\bcovers\s+((?:R\d+(?:\s*,\s*|\s+|$))+)/g)) for (const id of match[1].match(/R\d+/g)) tagged.add(id);
  }
  return tagged;
}

export function tagProblems({ added, ledger, covers }) {
  const tagged = taggedRequirements(added);
  return covers.filter((id) => !tagged.has(id)).map((id) => {
    const requirement = ledger.requirements.find((item) => item.id === id);
    return `Requirement ${id} (${requirement?.text ?? 'see the list above'}) has no test tagged \`// covers ${id}\`. Write a test that checks exactly this rule, including the case where it must not apply, and put that comment on the line above the test or subtest.`;
  });
}

const runGo = (project, env, moduleDir, args, timeoutMs) => spawnSync('go', args, { cwd: join(project, moduleDir), env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 27 });
const relative = (moduleDir, file) => (moduleDir === '.' ? file : file.slice(moduleDir.length + 1));
const inModule = (moduleDir, file) => moduleDir === '.' || file.startsWith(`${moduleDir}/`);
const packageArgument = (directory) => (directory === '.' ? '.' : `./${directory}`);

/** Parse a Go cover profile into blocks by file suffix. */
export function parseProfile(text) {
  const blocks = [];
  for (const row of text.split('\n')) {
    const match = /^(.+?):(\d+)\.\d+,(\d+)\.\d+ (\d+) (\d+)$/.exec(row);
    if (match) blocks.push({ name: match[1], start: Number(match[2]), end: Number(match[3]), statements: Number(match[4]), count: Number(match[5]) });
  }
  return blocks;
}

/** Which added statement lines run in a test and which never do. */
export function coverageOfAdded({ blocks, added, moduleDir }) {
  const covered = {};
  const uncovered = {};
  for (const [file, lines] of Object.entries(added)) {
    if (!isGoSource(file) || !inModule(moduleDir, file)) continue;
    const suffix = `/${relative(moduleDir, file)}`;
    const own = blocks.filter((block) => block.name.endsWith(suffix) || block.name === relative(moduleDir, file));
    for (const { line } of lines) {
      const around = own.filter((block) => block.start <= line && line <= block.end);
      if (!around.length) continue;
      (around.some((block) => block.count > 0) ? (covered[file] ??= []) : (uncovered[file] ??= [])).push(line);
    }
  }
  return { covered, uncovered };
}

const ranges = (lines) => {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out = [];
  for (const line of sorted) { const last = out.at(-1); if (last && line === last[1] + 1) last[1] = line; else out.push([line, line]); }
  return out.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ');
};

export function coverageReport({ project, env, moduleDir, added, timeoutMs = 400_000 }) {
  const sources = Object.keys(added).filter((file) => isGoSource(file) && inModule(moduleDir, file));
  if (!sources.length) return { skipped: 'no Go source lines were added' };
  const testDirs = Object.keys(added).filter((file) => isGoTest(file) && inModule(moduleDir, file)).map((file) => posix.dirname(relative(moduleDir, file)));
  const sourceDirs = [...new Set(sources.map((file) => posix.dirname(relative(moduleDir, file))))];
  const dirs = [...new Set([...sourceDirs, ...testDirs])];
  const directory = mkdtempSync(join(tmpdir(), 'acp-cover-'));
  try {
    const profile = join(directory, 'cover.out');
    const result = runGo(project, env, moduleDir, ['test', '-count=1', `-coverprofile=${profile}`, `-coverpkg=${sourceDirs.map(packageArgument).join(',')}`, ...dirs.map(packageArgument)], timeoutMs);
    if (!existsSync(profile)) return { skipped: `the tests did not produce a cover profile (exit ${result.status})` };
    return { ...coverageOfAdded({ blocks: parseProfile(readFileSync(profile, 'utf8')), added, moduleDir }), testDirs, sourceDirs };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

const swaps = [[/\s==\s/, ' != '], [/\s!=\s/, ' == '], [/\s>=\s/, ' < '], [/\s<=\s/, ' > '], [/\s&&\s/, ' || '], [/\s\|\|\s/, ' && '], [/\s>\s/, ' <= '], [/\s<\s/, ' >= '],
  [/\breturn true\b/, 'return false'], [/\breturn false\b/, 'return true']];

/** One flipped condition for a line, or null when the line has none worth flipping. */
export function mutate(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return null;
  for (const [pattern, replacement] of swaps) {
    const match = pattern.exec(text);
    if (!match) continue;
    const quotes = (text.slice(0, match.index).match(/["`]/g) ?? []).length;
    if (quotes % 2 === 1) continue;
    return text.replace(pattern, replacement);
  }
  return null;
}

/** Up to `limit` mutants on covered added lines, spread over files rather than all in the first one. */
export function chooseMutants({ added, covered, limit, skip = new Set() }) {
  const perFile = Object.entries(covered).map(([file, lines]) => [file, lines.map((line) => {
    const text = added[file]?.find((item) => item.line === line)?.text;
    const changed = text === undefined ? null : mutate(text);
    return changed === null || skip.has(`${file}:${text}`) ? null : { file, line, from: text, to: changed };
  }).filter(Boolean)]);
  const chosen = [];
  for (let round = 0; chosen.length < limit; round += 1) {
    let any = false;
    for (const [, mutants] of perFile) { if (mutants[round] && chosen.length < limit) { chosen.push(mutants[round]); any = true; } }
    if (!any) break;
  }
  return chosen;
}

export const newTestNames = (added) => [...new Set(Object.entries(added).filter(([file]) => isGoTest(file)).flatMap(([, lines]) => lines.map(({ text }) => /^func (Test\w+)\(/.exec(text)?.[1]).filter(Boolean)))];

/** Flip each chosen condition, run only the new tests, and report the ones that still pass. */
export function mutationSurvivors({ project, env, moduleDir, mutants, tests, testDirs, timeoutMs = 150_000 }) {
  const survivors = [];
  let inconclusive = 0;
  for (const mutant of mutants) {
    const path = join(project, mutant.file);
    const original = readFileSync(path, 'utf8');
    const lines = original.split('\n');
    if (lines[mutant.line - 1] !== mutant.from) { inconclusive += 1; continue; }
    lines[mutant.line - 1] = mutant.to;
    try {
      writeFileSync(path, lines.join('\n'));
      const dirs = [...new Set([posix.dirname(relative(moduleDir, mutant.file)), ...testDirs])];
      const result = runGo(project, env, moduleDir, ['test', '-count=1', '-run', `^(${tests.join('|')})$`, ...dirs.map(packageArgument)], timeoutMs);
      const output = `${result.stdout}${result.stderr}`;
      if (result.status === 0) survivors.push(mutant);
      else if (!/--- FAIL|panic:/.test(output)) inconclusive += 1;
    } finally { writeFileSync(path, original); }
  }
  return { survivors, inconclusive };
}

const shown = (text) => text.trim().slice(0, 110);

/**
 * The deterministic checks as problems for the coder, in the words the coder can act on. `state` remembers which added lines were already
 * mutated, so each slice is checked on what it added and not on the whole workspace again.
 */
export function deterministicGate({ project, env, moduleDir, ledger = null, covers = [], options = {}, state = { mutated: new Set() } }) {
  const { coverageMinimum = 0.85, mutants: mutantLimit = 6 } = options;
  const added = addedLines(project);
  const problems = [];
  if (ledger && covers.length) problems.push(...tagProblems({ added, ledger, covers }));
  const coverage = options.coverage === false ? { skipped: 'off' } : coverageReport({ project, env, moduleDir, added });
  const detail = { coverage: coverage.skipped ?? null };
  if (!coverage.skipped) {
    const count = (map) => Object.values(map).reduce((total, lines) => total + lines.length, 0);
    const covered = count(coverage.covered);
    const uncovered = count(coverage.uncovered);
    Object.assign(detail, { covered, uncovered });
    if (covered + uncovered && covered / (covered + uncovered) < coverageMinimum) {
      problems.push(`No test runs these lines you added: ${Object.entries(coverage.uncovered).map(([file, lines]) => `${file} lines ${ranges(lines)}`).join('; ')}. Either a test must reach them (through the code a user or caller would use) or they are dead code and must go.`);
    }
    const tests = newTestNames(added);
    if (options.mutation !== false && tests.length) {
      const mutants = chooseMutants({ added, covered: coverage.covered, limit: mutantLimit, skip: state.mutated });
      mutants.forEach((mutant) => state.mutated.add(`${mutant.file}:${mutant.from}`));
      const { survivors, inconclusive } = mutationSurvivors({ project, env, moduleDir, mutants, tests, testDirs: coverage.testDirs ?? [] });
      Object.assign(detail, { mutants: mutants.length, survived: survivors.length, inconclusive });
      for (const mutant of survivors) {
        problems.push(`Changing ${mutant.file} line ${mutant.line} from \`${shown(mutant.from)}\` to \`${shown(mutant.to)}\` makes none of your new tests fail, so they do not depend on it. Add or tighten a test so that this condition matters: assert the result both when it holds and when it does not.`);
      }
    }
  }
  return { problems, detail };
}

/** Files changed so far, with their content, so a slice that ends broken can be thrown away. */
export function snapshot(project) {
  const names = spawnSync('git', ['-C', project, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map((row) => row.slice(3));
  return Object.fromEntries(names.map((name) => [name, existsSync(join(project, name)) ? readFileSync(join(project, name), 'utf8') : null]));
}

export function restore(project, saved) {
  const now = snapshot(project);
  for (const name of Object.keys(now)) {
    if (name in saved) continue;
    const tracked = spawnSync('git', ['-C', project, 'ls-files', '--error-unmatch', '--', name], { encoding: 'utf8' }).status === 0;
    if (tracked) spawnSync('git', ['-C', project, 'checkout', 'HEAD', '--', name]);
    else rmSync(join(project, name), { force: true });
  }
  for (const [name, content] of Object.entries(saved)) {
    if (content === null) rmSync(join(project, name), { force: true }); else writeFileSync(join(project, name), content);
  }
}

/** The ledger as the coder sees it: only this slice's rules, with the tagging instruction. */
export function ledgerNote(ledger, covers) {
  if (!ledger || !covers.length) return '';
  return ['# Rules this slice must satisfy and test', ...covers.map((id) => `- ${id}: ${ledger.requirements.find((item) => item.id === id)?.text ?? ''}`),
    '', 'For each rule above, write a test that checks it, with the comment `// covers R1` (its id) on the line above the test or subtest. A rule with no tagged test counts as not done.'].join('\n');
}
