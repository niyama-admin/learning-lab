import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { evalRoot, toolEnvironment } from './workspace.mjs';
import { writeFileSync } from 'node:fs';

const toolsPython = join(evalRoot, '..', '..', 'openhands-tools', 'acp_restricted_tools.py');

/**
 * Whether the real tool executor accepts a task's configuration (path shapes, command ids) and answers a request. A task whose paths or
 * commands it rejects would make every model fail for a reason that is not the model's; validate-suite refuses such a task up front.
 */
export function checkToolConfiguration({ task, workspaceRoot }) {
  const configPath = join(workspaceRoot, 'bridge-config.json');
  writeFileSync(configPath, JSON.stringify({ allowedReadPaths: [...new Set([...(task.readPaths ?? []), ...task.ownedPaths])], allowedWritePaths: task.ownedPaths, validationCommands: task.validation }));
  const result = spawnSync('python3', ['-I', join(evalRoot, 'lib', 'tools_bridge.py'), toolsPython, workspaceRoot, configPath], {
    env: toolEnvironment(), input: `${JSON.stringify({ id: 1, tool: 'list_repository_tree', args: {} })}\n`, encoding: 'utf8', timeout: 30_000 });
  const reply = (result.stdout ?? '').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((entry) => entry?.id === 1);
  if (result.status !== 0 || !reply) return { ok: false, detail: `${(result.stderr ?? '').trim().split('\n').slice(-1)[0] || `exit ${result.status}`}` };
  return { ok: true, detail: reply.error ? `answered with: ${String(reply.error).slice(0, 100)}` : '' };
}
