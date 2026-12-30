import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

import { initialMessage } from '../../../src/runtime/openhands-conversation-factory.mjs';
import { readOutputCharsByModel } from '../../../src/runtime/openhands-agent-server-client.mjs';
import { createOpenHandsModelProxy, localModels } from '../../../src/runtime/openhands-model-proxy.mjs';
import { continuationMessage, maximumContinuations } from '../../../src/runtime/local-run-continuation.mjs';
import { planCoverage } from '../../../src/runtime/plan-coverage.mjs';
import { defectRounds } from '../../../src/runtime/local-defect-review.mjs';
import { gradeWorkspace } from './grade.mjs';
import { checkToolCall } from './schema-check.mjs';
import { evalRoot, git, prepareWorkspace, readChanges, toolEnvironment } from './workspace.mjs';

const toolsSchema = JSON.parse(readFileSync(join(evalRoot, 'lib', 'tools.schema.json'), 'utf8'));
const toolsPython = join(evalRoot, '..', '..', 'openhands-tools', 'acp_restricted_tools.py');
const SYSTEM = 'You are a software engineering agent working in a checked-out repository. You can act only through the provided tools. Think briefly, then act; reply in plain text without a tool call only when the work is finished.';

/** The real tool executors, one process per run, spoken to in JSON lines. */
function startBridge({ root, config, env = {} }) {
  const configPath = join(root, 'bridge-config.json');
  writeFileSync(configPath, JSON.stringify(config));
  const child = spawn('python3', ['-I', join(evalRoot, 'lib', 'tools_bridge.py'), toolsPython, root, configPath], { env: toolEnvironment(env), stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 1;
  let dead = null;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-1500); });
  child.stdin.on('error', () => {});
  createInterface({ input: child.stdout }).on('line', (line) => {
    try { const reply = JSON.parse(line); pending.get(reply.id)?.(reply); pending.delete(reply.id); } catch { /* not a reply */ }
  });
  child.on('exit', (code) => { dead = `the tool bridge exited (code ${code}): ${stderr.trim().split('\n').slice(-2).join(' ')}`; for (const resolve of pending.values()) resolve({ error: dead }); pending.clear(); });
  child.on('error', (error) => { dead = `the tool bridge could not start: ${error.message}`; });
  return {
    get dead() { return dead; },
    call: (tool, args) => new Promise((resolve) => { if (dead) { resolve({ error: dead }); return; } const id = nextId; nextId += 1; pending.set(id, resolve); child.stdin.write(`${JSON.stringify({ id, tool, args })}\n`); }),
    stop: () => child.kill(),
  };
}

/** The proxy's own log lines for one call, counted by what they say about the model's answer. */
function countProxyEvents(events) {
  const counts = {};
  const bump = (name) => { counts[name] = (counts[name] ?? 0) + 1; };
  for (const event of events) {
    if (event.event === 'openhands_proxy_provider_response') {
      if (event.status >= 500) bump('serverErrors');
      if (event.emptyChoices > 0) bump('emptyAnswers');
      if (event.truncatedToolCall) bump('truncatedToolCalls');
    } else if (event.event === 'openhands_proxy_text_tool_calls_recovered') bump('textToolCallsRecovered');
    else if (event.event === 'openhands_proxy_truncated_call_retried') bump('truncatedCallRetries');
    else if (event.event === 'openhands_proxy_unparseable_call_retried') bump('unparseableCallRetries');
    else if (event.event === 'openhands_proxy_history_trimmed') bump('historyTrims');
    else if (event.event === 'openhands_proxy_request_rejected') bump('requestsRejected');
  }
  return counts;
}

async function complete({ proxy, token, model, messages, tools = toolsSchema }) {
  const events = [];
  const original = console.info;
  console.info = (line) => { try { events.push(JSON.parse(line)); } catch { /* not a proxy record */ } };
  try {
    const response = await proxy.handle(new Request('http://proxy/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: `openai/${model}`, stream: false, messages, tools }) }));
    return { status: response.status, body: await response.json().catch(() => null), events };
  } finally { console.info = original; }
}

const short = (value, limit = 160) => String(value ?? '').replace(/\s+/g, ' ').slice(0, limit);

/** The arm with no checks: the same brief without the commands, and told so. Nothing else about the message changes. */
export function withoutChecks(message) {
  return [message.replace(/\nRequired validation commands:\n(?:- .*\n)+/, '')
    .replace(/\nYou may perform at most \d+ edit-and-validation iterations\./, '')
    .replace(', inspect_git_diff, and run every required validation command.', ' and inspect_git_diff.')
    .replace(' Use only the required validation command ids listed above.', '')
    .replace(/\nInspect the diff and run every required validation command[^\n]*/, '')
    .replace(/\nValidation counts only when[^\n]*/, '')
    .replace(': diff-based validation such as git diff --check rejects trailing whitespace', ''),
  '', 'You cannot run builds or tests. When the change and its tests are written, reply with a short summary.'].join('\n');
}

/** The role policy's own orders to run checks. Only the policy is filtered: a story may use the word for its own features. */
export const policyWithoutChecks = (policy) => policy.split('\n').filter((line) => !/validation/i.test(line)).join('\n');

/** What a tool reply says about checks is taken out too: plan gaps and the reminder to re-validate. */
export function withoutCheckNotes(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  return Object.fromEntries(Object.entries(payload).filter(([name, value]) => name !== 'planCoverage' && !(typeof value === 'string' && value.includes('run_profile_validation'))));
}

const readingTools = ['read_repository_file', 'search_repository', 'list_repository_tree'];

/** A local model that may only look at the code and then answers in text: the planner that splits a story into slices. */
export async function askReading({ task, workspace, prompt, model, baseUrl, maximumTurns = 60, maximumMilliseconds = 1_200_000, reasoningEffort = 'none', fetchImpl = fetch }) {
  localModels.add(model);
  const token = 'e'.repeat(40);
  const proxy = createOpenHandsModelProxy({ sessionToken: token, provider: 'ollama', model, maxOutputTokens: 16_000, ollamaBaseUrl: baseUrl, providerRetryDelayMs: 500, reasoningEffort, fetchImpl });
  const started = awake();
  const bridge = startBridge({ env: task.env, root: workspace.root, config: { allowedReadPaths: [...new Set([...(task.readPaths ?? []), ...task.ownedPaths])], allowedWritePaths: task.ownedPaths, validationCommands: task.validation, readOutputChars: readOutputCharsByModel[model] ?? null } });
  const tools = toolsSchema.filter((tool) => readingTools.includes(tool.function.name));
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }];
  let failures = 0;
  try {
    for (let turn = 1; turn <= maximumTurns; turn += 1) {
      if (awake() - started > maximumMilliseconds) throw new Error('planner_time_cap');
      if (turn === maximumTurns - 3) messages.push({ role: 'user', content: 'Stop reading now and reply with the JSON.' });
      const { status, body } = await complete({ proxy, token, model, messages, tools });
      const message = body?.choices?.[0]?.message;
      if (status !== 200 || !message) { failures += 1; if (failures >= 3) throw new Error('planner_model_unavailable'); continue; }
      const calls = (message.tool_calls ?? []).map((call, index) => ({ ...call, id: call.id ?? `call_${turn}_${index}` }));
      messages.push({ role: 'assistant', content: message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) return { result: message.content ?? '', turns: turn, total_cost_usd: 0 };
      for (const call of calls) {
        let args = null;
        try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function.arguments; } catch { args = null; }
        const problems = args === null ? ['arguments are not valid JSON'] : checkToolCall(tools, call);
        const reply = problems.length ? { error: problems.join('; ') } : await bridge.call(call.function.name, args);
        messages.push({ role: 'tool', tool_call_id: call.id, content: reply.error === undefined ? JSON.stringify(reply.payload, null, 2) : `Error executing tool: ${reply.error}` });
      }
    }
    throw new Error('planner_turn_cap');
  } finally { bridge.stop(); }
}

/**
 * One model, one task, one repeat: the model works in a scratch workspace through the same proxy and tool code as production until it
 * finishes, settles (every validation passes with no plan gaps), runs out of turns or time, or cannot be reached; then it is graded.
 */
export const maximumFixerTurns = 30;
const fixerMilliseconds = 900_000;
export function fixerMessage(problems) {
  return [
    'A change for this story is already in the workspace and passes its checks. A reviewer read the diff and reported the possible faults below. The reviewer is sometimes wrong.',
    '', 'Possible faults:', ...problems.map((problem) => `- ${problem}`),
    '', 'Start with inspect_git_diff. For each fault, read the code it names and decide whether it is real. Fix only the real ones, with the smallest change; keep the rest of the change as it is and do not rewrite it. Add or correct a test that would have caught each fault you fix, then run every required validation command. If none is real, change nothing and say why.',
  ].join('\n');
}

// Time that does not run while the machine sleeps: a closed lid is not slow work, so it must not trip a time limit or look like an unavailable model.
const awake = () => performance.now();

export async function runAgentTask({ task, suiteDir, suite, model, repeat, baseUrl, defectReview = null, fixer = null, context = '', reasoningEffort = null, hosted = null, checks = true, workspace: shared = null, graded = true, log = () => {} }) {
  localModels.add(model);
  const workspace = shared ?? prepareWorkspace({ suiteDir, task });
  // A slice of a story plans only its own files; the rest of the story's files stay writable.
  const planPaths = task.planPaths ?? task.ownedPaths;
  // A test written before the coder starts is kept out of git, so it never counts as a change, and is taken away again before grading.
  const visible = task.visibleFile ? join(workspace.project, task.visibleFile.path) : null;
  if (visible) {
    mkdirSync(dirname(visible), { recursive: true });
    writeFileSync(visible, task.visibleFile.content);
    appendFileSync(join(workspace.project, '.git', 'info', 'exclude'), `\n/${task.visibleFile.path}\n`);
  }
  const token = 'e'.repeat(40);
  const started = awake();
  let activeModel = model;
  // A hosted baseline gets the same tools, turns and history budget as the local coder; only the model differs.
  let proxy = hosted ? createOpenHandsModelProxy({ sessionToken: token, provider: 'digitalocean', model, modelAccessKey: hosted.accessKey, evalModels: [model], hostedContextTokens: 262_144, maxOutputTokens: 8000, providerRetryDelayMs: 10_000, fetchImpl: hosted.fetchImpl ?? fetch }) : createOpenHandsModelProxy({ sessionToken: token, provider: 'ollama', model, maxOutputTokens: 8000, ollamaBaseUrl: baseUrl, providerRetryDelayMs: 500, reasoningEffort });
  const bridge = startBridge({ env: task.env, root: workspace.root, config: { allowedReadPaths: [...new Set([...(task.readPaths ?? []), ...task.ownedPaths])], allowedWritePaths: task.ownedPaths, validationCommands: task.validation, readOutputChars: readOutputCharsByModel[model] ?? null } });
  const request = { executionBrief: `${task.title}\n\n${task.brief}`, acceptanceCriteria: task.acceptanceCriteria, allowedReadPaths: [...new Set([...(task.readPaths ?? []), ...task.ownedPaths])],
    allowedWritePaths: planPaths, ...(task.planPaths ? { supportWritePaths: task.ownedPaths.filter((path) => !planPaths.includes(path)) } : {}), requiredValidationIds: task.validation.map((command) => command.id), maxIterations: 12, role: task.requireTest ? 'frontend_engineer' : 'devops_engineer' };
  const messages = [{ role: 'system', content: SYSTEM }, { role: 'user', content: [checks ? initialMessage(request, suite.policy ?? '') : withoutChecks(initialMessage(request, policyWithoutChecks(suite.policy ?? ''))), context].filter(Boolean).join('\n\n') }];
  const tools = checks ? toolsSchema : toolsSchema.filter((tool) => tool.function.name !== 'run_profile_validation');
  const stats = { turns: 0, toolCalls: 0, toolErrors: 0, protocolErrors: 0, tokens: { prompt: 0, completion: 0 }, proxy: {} };
  const trace = [];
  const passedSinceEdit = new Set();
  let continuations = 0;
  let consecutiveFailures = 0;
  let endReason = 'turn_cap';
  let maxTurns = task.maxTurns ?? suite.defaults?.maxTurns ?? 30;
  // Production's defect review, when asked for. The attempt is also graded as it stood before the first findings, so one run shows what the
  // review changed; neither grade is ever shown to the coder or the reviewer.
  // With a fixer, one lot of findings goes to a stronger hosted model in a fresh conversation over the same workspace, not back to the coder.
  const nextFindings = defectReview ? defectRounds(defectReview, fixer ? { maximumRounds: 1 } : {}) : null;
  let beforeReview = null;
  const reviews = [];
  // Deterministic checks (requirement tags, coverage of added lines, mutation) run when the coder has settled; their problems go back to the same conversation.
  let gateRounds = 0;
  const gateBack = async () => {
    if (!checks || !task.gate || gateRounds >= (task.gateRounds ?? 2)) return false;
    const { problems, detail } = await task.gate({ project: workspace.project });
    trace.push({ gate: detail, problems: problems.length });
    if (!problems.length) return false;
    gateRounds += 1;
    passedSinceEdit.clear();
    messages.push({ role: 'user', content: continuationMessage(problems) });
    return true;
  };
  const sentBack = async () => {
    if (!nextFindings) return false;
    readChanges(workspace.project);
    const { problems } = await nextFindings({ brief: request.executionBrief, acceptanceCriteria: request.acceptanceCriteria, patch: git(workspace.project, 'diff') });
    if (!problems.length) return false;
    if (!beforeReview) { const { score, success, components } = gradeWorkspace({ task, suiteDir, project: workspace.project }); beforeReview = { score, success, components }; }
    reviews.push(problems);
    passedSinceEdit.clear();
    if (!fixer) { messages.push({ role: 'user', content: continuationMessage(problems, 'defects') }); return true; }
    activeModel = fixer.model;
    proxy = createOpenHandsModelProxy({ sessionToken: token, provider: 'digitalocean', model: fixer.model, modelAccessKey: fixer.accessKey, maxOutputTokens: 8000, providerRetryDelayMs: 2000, fetchImpl: fixer.fetchImpl ?? fetch });
    fixerUse = { model: fixer.model, findings: problems.length, coderTurns: stats.turns, turns: 0, tokens: { prompt: 0, completion: 0 } };
    messages.length = 0;
    messages.push({ role: 'system', content: SYSTEM }, { role: 'user', content: [initialMessage(request, suite.policy ?? ''), fixerMessage(problems)].join('\n\n') });
    maxTurns = stats.turns + maximumFixerTurns;
    deadline = Math.max(deadline, awake() + fixerMilliseconds);
    return true;
  };
  let fixerUse = null;
  let sleptMs = 0;
  let deadline = started + (task.timeLimitSeconds ?? 1500) * 1000;
  try {
    for (let turn = 1; turn <= maxTurns; turn += 1) {
      if (fixerUse && stats.turns >= maxTurns) break;
      if (awake() > deadline) { endReason = 'time_cap'; break; }
      const modelStarted = awake();
      const wallStarted = Date.now();
      const { status, body, events } = await complete({ proxy, token, model: activeModel, messages, tools });
      const modelMs = awake() - modelStarted;
      const sleptThisTurn = Math.max(0, (Date.now() - wallStarted) - modelMs);
      if (sleptThisTurn > 30_000) sleptMs += sleptThisTurn;
      const trimEvent = events.find((event) => event.event === 'openhands_proxy_history_trimmed');
      for (const [name, count] of Object.entries(countProxyEvents(events))) stats.proxy[name] = (stats.proxy[name] ?? 0) + count;
      const message = body?.choices?.[0]?.message;
      if (status !== 200 || !message) {
        // A request that failed because the machine slept in the middle of it is tried again, not counted.
        if (sleptThisTurn > 30_000) { trace.push({ turn, slept: Math.round(sleptThisTurn / 1000) }); await new Promise((resolve) => setTimeout(resolve, 15_000)); continue; }
        consecutiveFailures += 1;
        trace.push({ turn, llmError: status, detail: short(body?.error?.detail ? JSON.stringify(body.error.detail) : body?.error?.code) });
        if (consecutiveFailures >= 3) { endReason = 'llm_unavailable'; break; }
        continue;
      }
      consecutiveFailures = 0;
      stats.turns += 1;
      stats.tokens.prompt += body.usage?.prompt_tokens ?? 0;
      stats.tokens.completion += body.usage?.completion_tokens ?? 0;
      if (fixerUse) { fixerUse.turns += 1; fixerUse.tokens.prompt += body.usage?.prompt_tokens ?? 0; fixerUse.tokens.completion += body.usage?.completion_tokens ?? 0; }
      const calls = (message.tool_calls ?? []).map((call, index) => ({ ...call, id: call.id ?? `call_${turn}_${index}` }));
      messages.push({ role: 'assistant', content: message.content ?? null, ...(calls.length ? { tool_calls: calls } : {}) });
      if (!calls.length) {
        const candidate = readChanges(workspace.project);
        const gaps = planCoverage({ changedPaths: candidate.changedPaths, allowedWritePaths: planPaths, role: request.role, addedByPath: candidate.addedByPath }).problems;
        // Why a reply carried no tool call is recorded: an empty one is a model or limit fault, not a decision to stop.
        const choice = body.choices[0];
        trace.push({ turn, final: short(message.content, 120), gaps: gaps.length, finish: choice.finish_reason ?? null, completionTokens: body.usage?.completion_tokens ?? 0,
          reasoningChars: String(message.reasoning ?? message.reasoning_content ?? '').length, promptTokens: body.usage?.prompt_tokens ?? 0, modelMs });
        if (checks && gaps.length && continuations < maximumContinuations) { continuations += 1; messages.push({ role: 'user', content: continuationMessage(gaps) }); continue; }
        if (!gaps.length && await sentBack()) continue;
        if (!gaps.length && await gateBack()) continue;
        endReason = 'final_answer';
        break;
      }
      if (bridge.dead) { endReason = 'bridge_failed'; trace.push({ turn, bridgeFailed: bridge.dead }); break; }
      const turnTrace = { turn, calls: [], modelMs, promptTokens: body.usage?.prompt_tokens ?? null, completionTokens: body.usage?.completion_tokens ?? null, ...(trimEvent ? { trimmed: trimEvent.toolResults, bytesBefore: trimEvent.bytesBefore, bytesAfter: trimEvent.bytesAfter } : {}) };
      for (const call of calls) {
        stats.toolCalls += 1;
        const name = call.function?.name;
        let args = null;
        try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function.arguments; } catch { args = null; }
        const problems = args === null ? ['arguments are not valid JSON'] : checkToolCall(tools, call);
        let content;
        let outcome = 'ok';
        if (problems.length) { stats.protocolErrors += 1; stats.toolErrors += 1; outcome = 'invalid'; content = `Error validating tool '${name}': ${problems.join('; ')}`; }
        else {
          const reply = await bridge.call(name, args);
          if (reply.error !== undefined) { stats.toolErrors += 1; outcome = 'refused'; content = `Error executing tool '${name}': ${reply.error}`; }
          else {
            content = JSON.stringify(checks ? reply.payload : withoutCheckNotes(reply.payload), null, 2);
            if (name === 'apply_repository_patch') passedSinceEdit.clear();
            if (name === 'run_profile_validation' && reply.payload?.status === 'passed' && !reply.payload?.planCoverage) passedSinceEdit.add(reply.payload.commandId);
            if (name === 'run_profile_validation' && reply.payload?.planCoverage) passedSinceEdit.delete(reply.payload.commandId);
          }
        }
        messages.push({ role: 'tool', tool_call_id: call.id, content });
        turnTrace.calls.push({ tool: name, path: args?.path ?? args?.command_id ?? args?.query ?? null, ...(args?.symbol ? { symbol: args.symbol } : {}), ...(args?.context_lines ? { context: args.context_lines } : {}), ...(args?.start_line ? { range: `${args.start_line}-${args.end_line ?? ''}` } : {}), mode: name === 'apply_repository_patch' && args ? (args.append !== undefined ? 'append' : args.content !== undefined ? 'create' : 'replace') : undefined, outcome, ...(outcome === 'ok' ? {} : { error: short(content, 200) }) });
      }
      trace.push(turnTrace);
      if (task.validation.every((command) => passedSinceEdit.has(command.id))) {
        if (await sentBack()) continue;
        if (await gateBack()) continue;
        endReason = 'settled';
        break;
      }
    }
    // Production would drop the fixer's commit if the visible checks failed afterwards, so that is the outcome that counts (`kept`).
    let fixerChecksPassed = null;
    if (fixerUse) {
      fixerChecksPassed = !planCoverage({ changedPaths: readChanges(workspace.project).changedPaths, allowedWritePaths: task.ownedPaths, role: request.role, addedByPath: readChanges(workspace.project).addedByPath }).problems.length;
      for (const command of task.validation) {
        if (!fixerChecksPassed) break;
        const reply = await bridge.call('run_profile_validation', { command_id: command.id });
        fixerChecksPassed = reply.payload?.status === 'passed' && !reply.payload?.planCoverage;
      }
    }
    if (visible) rmSync(visible, { force: true });
    const grade = graded ? gradeWorkspace({ task, suiteDir, project: workspace.project }) : {};
    return { kind: 'task', model, task: task.id, family: task.family, repeat, ...grade, ...stats, endReason, asleepSeconds: Math.round(sleptMs / 1000), continuations, ...(nextFindings ? { reviews, beforeReview: beforeReview ?? { score: grade.score, success: grade.success, components: grade.components } } : {}), seconds: Math.round((Date.now() - started) / 100) / 10, trace, ...(fixerUse ? { fixer: { ...fixerUse, checksPassed: fixerChecksPassed }, kept: fixerChecksPassed ? { score: grade.score, success: grade.success, components: grade.components } : beforeReview } : {}) };
  } finally { bridge.stop(); if (!shared) workspace.cleanup(); }
}
