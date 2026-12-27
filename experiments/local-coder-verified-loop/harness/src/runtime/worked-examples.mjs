// Worked examples for a coder: the merged changes most like the story, taken from history that the story's base revision already holds, so a
// replayed story can never be shown its own answer. Similarity is the files and directories to be changed, then the words the story and the
// earlier change share (rare words count for more).
const maximumCandidates = 600;
const maximumDiffLines = 250;
const maximumExampleCharacters = 7_000;
const stop = new Set(['the', 'and', 'for', 'that', 'with', 'from', 'this', 'must', 'not', 'are', 'its', 'when', 'each', 'one', 'new', 'add', 'func', 'return', 'string', 'error', 'test', 'merge', 'pull', 'request', 'branch']);
export const words = (text) => new Set((String(text).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? []).filter((word) => !stop.has(word)));
const directory = (path) => path.slice(0, path.lastIndexOf('/') + 1);
const isTest = (path) => path.endsWith('_test.go');

/** Merged changes reachable from `baseSha` that touch Go source and a Go test under `module` and are small enough to read. */
export function pastChanges({ git, baseSha, module }) {
  const log = git('log', baseSha, '--first-parent', '--merges', `--max-count=${maximumCandidates * 3}`, '--format=%x1e%H%x1f%B%x1f', '--numstat', '--diff-merges=first-parent', '--', module);
  return log.split('\x1e').filter(Boolean).map((record) => {
    const [sha, message, stats] = record.split('\x1f');
    const files = String(stats).split('\n').map((line) => line.split('\t')).filter((row) => row.length === 3 && row[2].endsWith('.go'))
      .map(([added, removed, path]) => ({ path, lines: Number(added) + Number(removed) || 0 }));
    return { sha, title: message.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('Merge pull request')).join(' ').slice(0, 200), files };
  }).filter((change) => change.files.some((file) => isTest(file.path)) && change.files.some((file) => !isTest(file.path))
    && change.files.reduce((total, file) => total + file.lines, 0) <= maximumDiffLines).slice(0, maximumCandidates);
}

export function rankChanges(changes, { story, paths }) {
  const wanted = words(story);
  const described = changes.map((change) => ({ change, words: words(`${change.title} ${change.files.map((file) => file.path.split('/').slice(-2).join(' ')).join(' ')}`) }));
  const count = new Map();
  for (const item of described) for (const word of item.words) count.set(word, (count.get(word) ?? 0) + 1);
  const targets = paths.filter((path) => !isTest(path));
  return described.map(({ change, words: own }) => {
    const touched = change.files.map((file) => file.path);
    const sameFile = targets.filter((path) => touched.includes(path)).length;
    const sameDirectory = targets.some((path) => touched.some((other) => directory(other) === directory(path))) ? 1 : 0;
    const shared = [...wanted].filter((word) => own.has(word)).reduce((total, word) => total + Math.log(1 + described.length / count.get(word)), 0);
    return { ...change, score: sameFile * 8 + sameDirectory * 4 + shared };
  }).sort((a, b) => b.score - a.score);
}

export function workedExamples({ git, baseSha, module, story, paths, limit = 2 }) {
  const chosen = rankChanges(pastChanges({ git, baseSha, module }), { story, paths }).filter((change) => change.score > 0).slice(0, limit);
  return chosen.map((change) => {
    const diff = git('diff', '-U3', `${change.sha}^1`, change.sha, '--', ...change.files.map((file) => file.path));
    return { sha: change.sha, title: change.title, files: change.files.map((file) => file.path),
      text: `### ${change.title}\n\`\`\`diff\n${diff.length > maximumExampleCharacters ? `${diff.slice(0, maximumExampleCharacters)}\n[cut]` : diff}\n\`\`\`` };
  });
}

export const examplesSection = (examples) => (examples.length ? ['## How similar changes were made in this repository before',
  'These are earlier, unrelated changes. Follow their conventions for structure and tests. Do not copy their behaviour, and read the current files before editing: they may have changed since.',
  ...examples.map((example) => example.text)].join('\n\n') : '');
