import { testEvidencePath } from '../workflow/engineering-change-manifest.mjs';
import { codeCriteria } from './local-acceptance-review.mjs';

/**
 * An acceptance test written before the coder starts (ACP-333). The model names the functions the story needs, where they live and which
 * files must use them, and writes one test of their behaviour; code decides whether that test is usable: it imports the real modules,
 * type-checks, and FAILS while the functions are empty (a test that passes against nothing proves nothing). The coder then has an
 * executable target it did not write, and `wiringProblems` checks by code that the named files use the functions.
 * `workspace` is { read(path), write(path, text), remove(path), run(workingDirectory, executable, args) -> { passed, output } }.
 */
export const acceptanceTestName = 'acp-acceptance.test';
const plainModule = /\.(?:ts|mts|js|mjs)$/;
const maximumFunctions = 4;

export const acceptanceTestSchema = Object.freeze({
  type: 'object', additionalProperties: false, required: ['testable', 'reason', 'functions', 'test'],
  properties: {
    testable: { type: 'boolean' }, reason: { type: 'string' },
    functions: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['name', 'module', 'signature', 'usedBy'],
      properties: { name: { type: 'string' }, module: { type: 'string' }, signature: { type: 'string' }, usedBy: { type: 'array', items: { type: 'string' } } } } },
    test: { type: 'string' },
  },
});

export const acceptanceTestInstructions = [
  'You write the acceptance test for a story BEFORE it is implemented. Another developer will implement it and must make your test pass without editing it.',
  'The test runs with `node --test`. It cannot render screens or components, so test the logic through plain functions.',
  '1. `functions`: the functions that carry the story\'s behaviour, at most four. Prefer the decisive one: the function that turns the user\'s choice into what the data call, query or output receives. Give each its `name`, the `module` (a plain .ts or .js file from the list of files this change may edit, never .tsx and never a test), its TypeScript `signature`, and `usedBy`: the files that must call it for the feature to work for the user (the screen or caller files; may be empty only when the story is just that function).',
  '2. `test`: the complete test file. It sits in the same folder as the first module. Import each function with a relative path including the extension, for example `import { name } from "./module.ts";`. Use only `node:test` and `node:assert/strict` besides project modules. Never define or copy any of the functions in the test.',
  'Test only behaviour the story or its criteria state: the values returned for concrete inputs, including the boundary cases the story names. Do not invent formats, labels or fields the story and the existing code do not show; read the existing code for the real ones.',
  'If nothing in the story can be tested through a plain function, set `testable` to false, say why in `reason`, and leave `functions` empty and `test` empty.',
].join('\n');

function exportsName(source, name) {
  return new RegExp(`export\\s+(?:async\\s+)?(?:function\\s*\\*?|const|let|class)\\s+${name}(?![\\w$])|export\\s*\\{[^}]*(?<![\\w$])${name}(?![\\w$])[^}]*\\}`).test(source ?? '');
}

const directoryOf = (path) => path.slice(0, path.lastIndexOf('/') + 1);

export function acceptanceTestPath(functions) {
  const first = functions[0].module;
  return `${directoryOf(first)}${acceptanceTestName}.${/\.m?ts$/.test(first) ? 'ts' : 'mjs'}`;
}

const writable = (path, writePaths) => writePaths.some((allowed) => (allowed.endsWith('/') ? path.startsWith(allowed) : path === allowed));

/** What is wrong with a proposal before anything runs. */
export function proposalProblems(proposal, writePaths) {
  const functions = proposal.functions ?? [];
  if (!functions.length || functions.length > maximumFunctions) return [`Name between one and ${maximumFunctions} functions.`];
  const problems = [];
  for (const { name, module, usedBy } of functions) {
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) problems.push(`"${name}" is not a function name.`);
    if (!plainModule.test(module) || testEvidencePath(module) || module.includes('..') || !writable(module, writePaths)) problems.push(`${module} is not a plain .ts or .js module this change may edit. Choose from: ${writePaths.join(', ')}.`);
    if ((usedBy ?? []).some((path) => path.includes('..') || testEvidencePath(path))) problems.push(`usedBy for ${name} must list production files.`);
    if (!new RegExp(`import\\s*\\{[^}]*(?<![\\w$])${name}(?![\\w$])[^}]*\\}\\s*from\\s*['"]\\.{1,2}/`).test(proposal.test)) problems.push(`The test does not import ${name} from its module by a relative path.`);
    if (new RegExp(`(?:function|const|let)\\s+${name}(?![\\w$])`).test(proposal.test)) problems.push(`The test defines ${name} itself; it must only import it.`);
  }
  const foreign = [...String(proposal.test).matchAll(/from\s*['"]([^'"]+)['"]/g)].map((match) => match[1]).filter((from) => !from.startsWith('.') && !from.startsWith('node:'));
  if (foreign.length) problems.push(`The test may import only node: modules and project files, not ${foreign.join(', ')}.`);
  return problems;
}

/** Runs the test against empty versions of the functions: it must load, type-check and fail. Restores every file it touched. */
export async function validateAcceptanceTest({ proposal, workspace, commands = [] }) {
  const testPath = acceptanceTestPath(proposal.functions);
  const folder = commands.map(({ workingDirectory }) => workingDirectory).filter((dir) => dir !== '.' && testPath.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)[0] ?? '.';
  const originals = new Map();
  try {
    for (const { name, module } of proposal.functions) {
      const source = await workspace.read(module);
      if (!originals.has(module)) originals.set(module, source);
      const current = await workspace.read(module);
      if (!exportsName(current, name)) {
        const stub = /\.m?ts$/.test(module) ? `export function ${name}(..._args: any[]): any { return undefined; }` : `export function ${name}() { return undefined; }`;
        await workspace.write(module, `${current ?? ''}\n${stub}\n`);
      }
    }
    await workspace.write(testPath, proposal.test);
    const relative = folder === '.' ? testPath : testPath.slice(folder.length + 1);
    const outcome = await workspace.run(folder, 'node', ['--test', '--test-reporter=tap', relative]);
    const output = String(outcome.output ?? '');
    const broken = /SyntaxError|ERR_MODULE_NOT_FOUND|ERR_UNKNOWN_FILE_EXTENSION|does not provide an export|ERR_UNSUPPORTED|ERR_INVALID_TYPESCRIPT|ReferenceError: \S+ is not defined/.exec(output);
    if (broken) return { problems: [`The test file does not load or run: ${output.slice(Math.max(0, broken.index - 300), broken.index + 500)}`] };
    if (outcome.passed) return { problems: ['The test passes while the functions are empty, so it checks nothing. Assert the values they must return.'] };
    for (const command of commands.filter(({ id, workingDirectory }) => /type|tsc/i.test(id) && workingDirectory === folder)) {
      const typed = await workspace.run(command.workingDirectory, command.executable, command.arguments);
      const mine = String(typed.output ?? '').split('\n').filter((line) => line.includes(acceptanceTestName));
      if (!typed.passed && mine.length) return { problems: [`The test does not type-check: ${mine.slice(0, 5).join('\n')}`] };
    }
    return { problems: [] };
  } finally {
    await workspace.remove(testPath);
    for (const [module, source] of originals) { if (source === null) await workspace.remove(module); else await workspace.write(module, source); }
  }
}

/** Files named as users of a tested function that do not mention it: written and tested, but not wired in. */
export async function wiringProblems({ functions, read }) {
  const problems = [];
  for (const { name, module, usedBy } of functions) {
    for (const path of (usedBy ?? []).filter((user) => user !== module)) {
      const lines = String(await read(path) ?? '').split('\n').filter((line) => !/^\s*(?:import|\/\/|\*|\/\*)/.test(line));
      if (!lines.some((line) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(line))) problems.push(`${path} must use ${name} from ${module}, and does not yet. Without that the feature does not reach the user.`);
    }
  }
  return problems;
}

/** The files the writer reads: plain modules whole, screens as their imports and declarations, within a bound. */
export function writerContext(files) {
  return Object.entries(files).filter(([, source]) => typeof source === 'string').map(([path, source]) => {
    const text = /\.(?:tsx|jsx)$/.test(path) && source.length > 6_000
      ? source.split('\n').filter((line) => /^\s*(?:import|export|function|const \w+ = |type|interface)\b|financial|fetch|query|filter|load/i.test(line)).join('\n').slice(0, 6_000)
      : source.slice(0, 14_000);
    return `## ${path}\n\`\`\`\n${text}\n\`\`\``;
  }).join('\n\n').slice(0, 60_000);
}

export function createAcceptanceTestWriter({ gateway, log = () => {}, maximumOutputTokens = 9_000, attempts = 3 }) {
  return async function write({ model, brief, acceptanceCriteria, writePaths, files, workspace, commands }) {
    const base = [`# Story and brief\n${String(brief ?? '').slice(0, 12_000)}`, `# Acceptance criteria\n${codeCriteria(acceptanceCriteria).map((item, index) => `${index + 1}. ${item}`).join('\n')}`,
      `# Files this change may edit\n${writePaths.join('\n')}`, `# Existing code\n${writerContext(files)}`].join('\n\n');
    let feedback = '';
    try {
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const reply = await gateway.createDraft({ model, role: 'acceptance_test_writer', instructions: acceptanceTestInstructions, input: `${base}${feedback}`,
          maxOutputTokens: maximumOutputTokens, requestPolicy: { maximumAttempts: 2, requestTimeoutMs: 900_000 }, structuredOutput: { schema: acceptanceTestSchema } });
        const proposal = JSON.parse(reply.output);
        if (proposal.testable === false) { log('info', 'local_acceptance_test_not_testable', { attempt }); return null; }
        let problems = proposalProblems(proposal, writePaths);
        if (!problems.length) ({ problems } = await validateAcceptanceTest({ proposal, workspace, commands }));
        if (!problems.length) {
          log('info', 'local_acceptance_test_written', { attempt, functions: proposal.functions.length });
          return { path: acceptanceTestPath(proposal.functions), content: proposal.test, functions: proposal.functions, attempts: attempt };
        }
        log('info', 'local_acceptance_test_rejected', { attempt, problems: problems.length });
        feedback = `\n\n# Your previous attempt was rejected\n${problems.join('\n').slice(0, 2_000)}\n\nPrevious test:\n${String(proposal.test).slice(0, 4_000)}`;
      }
      return null;
    } catch (error) {
      // The story goes ahead without a test rather than failing on the writer.
      log('warning', 'local_acceptance_test_unavailable', { reason: String(error?.message ?? 'error').slice(0, 80) });
      return null;
    }
  };
}
