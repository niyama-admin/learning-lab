// The frontier baseline: the same story, workspace and grader as a local attempt, but done by Claude Code with its own tools and loop.
// It measures "what the founder would get from Claude Code", not the model alone in ACP's harness.
import { execFile } from 'node:child_process';

import { gradeWorkspace } from './grade.mjs';
import { prepareWorkspace, toolEnvironment } from './workspace.mjs';

export function baselinePrompt(task, { checks = true } = {}) {
  return [
    task.title, '', task.brief, '', 'Acceptance criteria:', ...task.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    '', `Change only these files: ${task.ownedPaths.join(', ')}.`, ...(task.requireTest ? ['Add or update tests for the new behaviour.'] : []),
    ...(checks ? ['', 'Before you finish, these commands must pass:', ...task.validation.map((command) => `- (in ${command.workingDirectory}) ${[command.executable, ...command.arguments].join(' ')}`)]
      : ['', 'You cannot run builds or tests. When the change and its tests are written, reply with a short summary.']),
  ].join('\n');
}

// Reads and edits stay inside the workspace (Claude Code asks for anything outside it, and there is nobody to answer), so the reference
// solution and hidden tests are out of reach. Shell is limited to the validation tools.
const allowedTools = ['Bash(go build:*)', 'Bash(go test:*)', 'Bash(go vet:*)', 'Bash(gofmt:*)', 'Bash(node --test:*)', 'Bash(git diff:*)', 'Bash(git status:*)'];

function claude({ command, model, prompt, cwd, env, timeoutMs, checks }) {
  const inherited = Object.fromEntries(Object.entries(env).filter(([name]) => name === 'CLAUDE_CODE_OAUTH_TOKEN' || !/^(CLAUDE|ANTHROPIC)/.test(name)));
  return new Promise((resolve) => {
    const child = execFile(command, ['-p', '--model', model, '--output-format', 'json', '--permission-mode', 'acceptEdits', '--setting-sources', 'project', '--strict-mcp-config',
      ...(checks ? ['--allowedTools', ...allowedTools] : []), '--disallowedTools', 'WebFetch', 'WebSearch', 'Task', ...(checks ? [] : ['Bash'])], { cwd, env: inherited, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
    (error, stdout, stderr) => {
      let reply = null;
      try { reply = JSON.parse(stdout); } catch { /* no reply */ }
      resolve({ reply, timedOut: Boolean(error?.killed), detail: String(stderr || error?.message || '').slice(-300) });
    });
    child.stdin.end(prompt);
  });
}

export async function runClaudeCodeTask({ task, suiteDir, model, repeat, checks = true, command = 'claude' }) {
  const workspace = prepareWorkspace({ suiteDir, task });
  const started = Date.now();
  try {
    const { reply, timedOut, detail } = await claude({ command, model, checks, prompt: baselinePrompt(task, { checks }), cwd: workspace.project, env: toolEnvironment(task.env), timeoutMs: (task.timeLimitSeconds ?? 1500) * 1000 });
    const usage = reply?.usage ?? {};
    const endReason = timedOut ? 'time_cap' : !reply ? 'llm_unavailable' : reply.is_error ? 'llm_unavailable' : 'final_answer';
    return { kind: 'task', model: `claude-code/${model}`, task: task.id, family: task.family, repeat, ...gradeWorkspace({ task, suiteDir, project: workspace.project }),
      turns: reply?.num_turns ?? 0, toolCalls: 0, toolErrors: 0, protocolErrors: 0, proxy: {}, continuations: 0,
      tokens: { prompt: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), completion: usage.output_tokens ?? 0 },
      costUsd: reply?.total_cost_usd ?? null, endReason, ...(endReason === 'llm_unavailable' ? { error: String(reply?.result ?? detail).slice(0, 300) } : {}),
      seconds: Math.round((Date.now() - started) / 100) / 10, trace: [] };
  } finally { workspace.cleanup(); }
}
