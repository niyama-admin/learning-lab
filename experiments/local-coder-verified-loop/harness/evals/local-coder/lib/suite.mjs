import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { evalRoot } from './workspace.mjs';

export const suitesRoot = join(evalRoot, 'suites');

function walk(directory) {
  return readdirSync(directory).sort().flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

/** A suite and its tasks. `only` limits the tasks; a task whose directory does not exist yet is skipped with a note, not an error. */
export function loadSuite(name, { only = null } = {}) {
  const suiteDir = join(suitesRoot, name);
  const suite = JSON.parse(readFileSync(join(suiteDir, 'suite.json'), 'utf8'));
  const skipped = [];
  const tasks = [];
  for (const id of suite.tasks) {
    if (only && !only.includes(id)) continue;
    const file = join(suiteDir, 'tasks', id, 'task.json');
    if (!existsSync(file)) { skipped.push(id); continue; }
    tasks.push(JSON.parse(readFileSync(file, 'utf8')));
  }
  const files = walk(suiteDir).filter((path) => !path.includes('/node_modules/'));
  const digest = createHash('sha256');
  for (const path of files) digest.update(path.slice(suiteDir.length)).update(readFileSync(path));
  return { suite, suiteDir, tasks, skipped, digest: digest.digest('hex').slice(0, 16) };
}
