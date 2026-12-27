import { testEvidencePath } from '../workflow/engineering-change-manifest.mjs';

/**
 * Whether a local candidate does what its plan asked before it is reported (ACP-333). an earlier run's coder passed every
 * validation with an unused import in App.tsx, two stub helpers and no test, and was refused only later for missing test
 * evidence. Every exact file the plan owns must change, and an application change must change a test; a directory write
 * path leaves room for new files and is not required to change.
 */
// Words a model writes when it stubs instead of implements (an earlier run: "for demonstration"; an earlier run: "mock list for testing purposes").
export const placeholderPattern = /\b(?:mock(?:ed)?|placeholder|stubbed?|for demonstration|for now|for testing purposes|in a real implementation|would typically|hard-?coded|sample data|todo|fixme)\b/i;

/** The added lines of non-test files that read like a stub; a test legitimately uses mocks and sample data. */
export function placeholderLines(addedByPath) {
  return Object.entries(addedByPath ?? {}).filter(([path]) => !testEvidencePath(path))
    .flatMap(([path, lines]) => lines.filter((line) => placeholderPattern.test(line)).map((line) => `${path}: ${line.trim().slice(0, 110)}`));
}

export function planCoverage({ changedPaths, allowedWritePaths, role, addedByPath = {} }) {
  const changed = new Set(changedPaths);
  const unchangedPlannedFiles = allowedWritePaths.filter((path) => !path.endsWith('/') && !changed.has(path));
  const testRequired = role === 'backend_engineer' || role === 'frontend_engineer';
  const testChanged = changedPaths.some((path) => testEvidencePath(path));
  const placeholders = placeholderLines(addedByPath);
  const problems = [
    ...(unchangedPlannedFiles.length ? [`The plan owns these files but the candidate does not change them: ${unchangedPlannedFiles.join(', ')}. Make the change each one is planned for.`] : []),
    ...(placeholders.length ? [`The candidate adds placeholder code: ${placeholders.slice(0, 3).join(' | ')}. Replace each with a real implementation that reads the reference files and reuses the repository's own code and API calls.`] : []),
    ...(testRequired && !testChanged ? ['The candidate changes no test file. Add or extend a test that exercises the logic this change adds; delivery refuses a change without test evidence.'] : []),
  ];
  return { unchangedPlannedFiles, testChanged, placeholders, problems };
}

/**
 * Files a planned test file legitimately needs beside it: the module it tests. an earlier run's plan owned financialYear.test.ts but not
 * financialYear.ts, so when the checks told the coder to move two helpers into that module the sandbox refused every write and the run
 * failed. These paths widen what may be written; they are never required to change, so they are kept apart from the plan's own files.
 */
export function testSupportPaths(ownedPaths) {
  const owned = new Set(ownedPaths);
  const found = new Set();
  for (const path of ownedPaths) {
    let match = /^(.*)\.(?:test|spec)\.(tsx?|jsx?|mjs)$/.exec(path);
    if (match) {
      const [, stem, extension] = match;
      const extensions = extension === 'ts' || extension === 'tsx' ? ['ts', 'tsx'] : [extension];
      for (const candidate of extensions) found.add(`${stem}.${candidate}`);
      continue;
    }
    match = /^(.*)_test\.go$/.exec(path);
    if (match) found.add(`${match[1]}.go`);
  }
  return [...found].filter((path) => !owned.has(path) && !testEvidencePath(path)).sort();
}

