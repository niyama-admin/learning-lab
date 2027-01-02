// One question to Claude Code with no tools: the prompt carries everything and the reply is text. Used where a stronger model writes
// something for the local coder (acceptance tests), so the hosted open-model path can be swapped in later behind the same call shape.
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { toolEnvironment } from './workspace.mjs';

export function claudeCall({ model, prompt, command = 'claude', timeoutMs = 1_200_000 }) {
  const env = Object.fromEntries(Object.entries(toolEnvironment()).filter(([name]) => name === 'CLAUDE_CODE_OAUTH_TOKEN' || !/^(CLAUDE|ANTHROPIC)/.test(name)));
  // An empty directory, so no repository instructions are read.
  const cwd = mkdtempSync(join(tmpdir(), 'acp-claude-call-'));
  return new Promise((resolve, reject) => {
    const child = execFile(command, ['-p', '--model', model, '--output-format', 'json', '--permission-mode', 'default', '--setting-sources', 'project', '--strict-mcp-config',
      '--disallowedTools', 'Bash', 'Edit', 'Write', 'Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'Task'], { cwd, env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      rmSync(cwd, { recursive: true, force: true });
      let reply = null;
      try { reply = JSON.parse(stdout); } catch { /* no reply */ }
      if (!reply || reply.is_error) { reject(new Error(String(reply?.result ?? stderr ?? error?.message).slice(0, 200))); return; }
      const usage = reply.usage ?? {};
      resolve({ text: String(reply.result ?? ''), tokens: { prompt: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), completion: usage.output_tokens ?? 0 }, costUsd: reply.total_cost_usd ?? null });
    });
    child.stdin.end(prompt);
  });
}
