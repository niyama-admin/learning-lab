import { timingSafeEqual } from 'node:crypto';

const cloudProviderUrl = 'https://inference.do-ai.run/v1/chat/completions';
// The local coding resources. qwen3-coder:30b is the incumbent; 14B-class candidates failed the resource canary and are deferred
// (ACP-321). qwen3.6:35b is admitted after evals/local-coder: it solved 9 of 14 tasks on every repeat against the incumbent's 5, passes
// 82% of the raw JSON tool-call cases against 55%, and is the only model that recovered from a refused edit (see that README).
// qwen3.6:35b-ctx256k is the same weights with the model's full 262,144-token context (num_ctx in its Modelfile); its context costs about 1 GB.
export const localModels = new Set(['qwen3-coder:30b', 'qwen3.6:35b', 'qwen3.6:35b-ctx256k']);
// 256 KB (about 64k tokens, a quarter of the model's context): an earlier run's first frontend run passed its validations and was cut off
// at 132,282 bytes against the former 128 KB after only 45 events. The message cap below is unchanged.
const maximumRequestBytes = 256 * 1024;
// 72 turns (3 iterations x 24) are about 150 messages, and the model re-sends all of them: an earlier run's coder was stopped at 130 messages
// by the former 128 while fixing its own typecheck error. The byte cap and the history trimming bound the size, not this count.
// 560 messages are about 280 turns, above the 240-turn ceiling in the agent-server client (an earlier run was cut off at 120 turns while progressing).
const maximumConversationMessages = 560;
// A request is parsed up to this size so old tool output can be trimmed to fit, instead of refused outright.
const maximumParsedRequestBytes = 2 * 1024 * 1024;
// When a conversation nears its budget, the oldest tool results (file reads, searches, diffs) are replaced with a one-line
// stub, keeping instructions, every edit and the most recent results. an earlier run's coders spent the whole budget reading
// App.tsx and the web reference and stopped before or soon after their first edit (GLM-5.3: 22 reads, no edit). A local
// budget is smaller, matching a 64k-token context at about three bytes a token; trimming goes well below the threshold
// so it happens rarely and Ollama's prompt cache is not invalidated on every call.
const historyBudgets = Object.freeze({ ollama: { trimAboveBytes: 150 * 1024, trimToBytes: 100 * 1024 }, digitalocean: { trimAboveBytes: 200 * 1024, trimToBytes: 140 * 1024 } });
const keptRecentToolResults = 6;
// The budgets above are sized for a 64k-token context. A model loaded with more (qwen3.6:35b holds its full 262k in the same 23 GB) keeps
// proportionally more of what it has read before old results are stubbed, up to four times as much, once the loaded context is known: a
// 64k budget on a 256k context made the model re-read files it had already seen (an earlier run read one file 99 times).
const maximumContextScale = 4;
// About three bytes of conversation text to a token.
const bytesPerContextToken = 3.2;
const defaultProviderTimeoutMs = 120_000;
// A local model answers slowly on a long coding conversation, costs nothing to wait for, and repeating a timed-out call
// only repeats the wait (an earlier run: a 263 s gap ended as two 120 s timeouts).
const defaultOllamaTimeoutMs = 600_000;
const maximumOllamaTimeoutMs = 900_000;
// The request cap above admits about 64k tokens. Ollama silently drops the start of a longer conversation (the system
// prompt and tool definitions) when its loaded context is smaller: an earlier run and an earlier run's coder conversations reached 44k to 56k
// tokens against Ollama's 32k default, then wrote tool calls as text or timed out.
export const minimumOllamaContextTokens = 65_536;
const defaultProviderRetryDelayMs = 250;
const maximumProviderAttempts = 2;
const fallbackRateLimitRetryAfterSeconds = 20;
const supportedCanaryModels = new Set(['openai-gpt-oss-20b', 'openai-gpt-oss-120b', 'glm-5.3-flash']);

function error(status, code, detail = null) {
  // detail is a safe reason code and counts only, so the agent run's diagnostics can say why a request was refused.
  const safe = {};
  for (const [key, value] of Object.entries(detail ?? {})) {
    if ((typeof value === 'number' && Number.isFinite(value)) || (typeof value === 'string' && /^[a-z_]{1,40}$/.test(value))) safe[key] = value;
  }
  return new Response(JSON.stringify({ error: { code, ...(Object.keys(safe).length ? { detail: safe } : {}) } }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}

function sameToken(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.length === right.length
    && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function normalizeModel(value) {
  return typeof value === 'string' ? value.replace(/^openai\//, '') : null;
}

function streamingDelta(message) {
  const delta = { ...(message ?? {}) };
  if (Array.isArray(delta.tool_calls)) delta.tool_calls = delta.tool_calls.map((call, index) => ({ ...call, index }));
  return delta;
}

/**
 * qwen3-coder sometimes writes a tool call in its own XML form inside the message text instead of as a tool call, most often
 * for a long edit (an earlier run's App.tsx edit). OpenHands then reads plain text, takes it as the final answer and ends the run with
 * no change. A complete call to a tool the request offered is turned back into a tool call, its parameters typed from that
 * tool's schema; anything partial, unknown or ambiguous is left as text.
 */
export function recoverTextToolCalls(body, tools = []) {
  let completion;
  try { completion = JSON.parse(body); } catch { return { body, recovered: 0 }; }
  if (!completion || !Array.isArray(completion.choices)) return { body, recovered: 0 };
  const schemas = new Map((Array.isArray(tools) ? tools : []).map((tool) => [tool?.function?.name, tool?.function?.parameters?.properties ?? {}]).filter(([name]) => typeof name === 'string'));
  let recovered = 0;
  for (const choice of completion.choices) {
    const message = choice?.message;
    if (!message || typeof message.content !== 'string' || (Array.isArray(message.tool_calls) && message.tool_calls.length)) continue;
    const blocks = [...message.content.matchAll(/<function=([\w.-]+)>([\s\S]*?)<\/function>/g)];
    if (!blocks.length || blocks.length > 16) continue;
    const calls = [];
    for (const [, name, inner] of blocks) {
      const properties = schemas.get(name);
      if (!properties) { calls.length = 0; break; }
      const args = {};
      for (const [, key, raw] of inner.matchAll(/<parameter=([\w.-]+)>\n?([\s\S]*?)\n?<\/parameter>/g)) {
        const type = properties[key]?.type;
        if (type === 'string' || (type === undefined && !/^\s*[[{]/.test(raw))) { args[key] = raw; continue; }
        try { args[key] = JSON.parse(raw); } catch { args[key] = raw; }
      }
      calls.push({ id: `call_text_${recovered + calls.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    }
    if (!calls.length) continue;
    const before = message.content.slice(0, message.content.search(/<tool_call>|<function=/)).trim();
    message.content = before || null;
    message.tool_calls = calls;
    choice.finish_reason = 'tool_calls';
    recovered += calls.length;
  }
  return recovered ? { body: JSON.stringify(completion), recovered } : { body, recovered: 0 };
}

function asStreamingResponse(body, model) {
  let completion;
  try { completion = JSON.parse(body); } catch { return null; }
  if (!completion || !Array.isArray(completion.choices)) return null;
  const chunk = {
    id: typeof completion.id === 'string' ? completion.id : 'acp-proxy',
    object: 'chat.completion.chunk',
    created: Number.isInteger(completion.created) ? completion.created : Math.floor(Date.now() / 1000),
    model,
    ...(completion.usage ? { usage: completion.usage } : {}),
    choices: completion.choices.map((choice, index) => ({ index: Number.isInteger(choice?.index) ? choice.index : index, delta: streamingDelta(choice?.message), finish_reason: choice?.finish_reason ?? 'stop' })),
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

function providerRejectionCategory(body) {
  let message;
  try { message = JSON.parse(body)?.error?.message; } catch { return undefined; }
  if (typeof message !== 'string') return undefined;
  return ['max_completion_tokens', 'reasoning_effort', 'tool_choice', 'tools', 'messages', 'model']
    .find((field) => message.toLowerCase().includes(field));
}

function retryAfterSeconds(value) {
  if (typeof value !== 'string' || !/^[0-9]{1,4}$/.test(value)) return undefined;
  const seconds = Number(value);
  return seconds >= 1 && seconds <= 120 ? seconds : undefined;
}

function safeIdentifier(value) {
  if (typeof value !== 'string') return undefined;
  const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return normalized || undefined;
}

function providerErrorMetadata(body) {
  let providerError;
  try { providerError = JSON.parse(body)?.error; } catch { return {}; }
  return {
    ...(safeIdentifier(providerError?.type) ? { providerErrorType: safeIdentifier(providerError.type) } : {}),
    ...(safeIdentifier(providerError?.code) ? { providerErrorCode: safeIdentifier(providerError.code) } : {}),
  };
}

function retryableProviderStatus(status) {
  return status === 408 || status === 500 || status === 502 || status === 503 || status === 504;
}

function wait(milliseconds) {
  return milliseconds > 0 ? new Promise((resolve) => setTimeout(resolve, milliseconds)) : Promise.resolve();
}

function messageShape(message) {
  return {
    role: typeof message?.role === 'string' ? message.role : 'invalid',
    contentType: message?.content === null ? 'null' : Array.isArray(message?.content) ? 'array' : typeof message?.content,
    hasToolCalls: Array.isArray(message?.tool_calls),
    hasFunctionCall: Boolean(message?.function_call),
  };
}

function providerResponseShape(body) {
  let completion;
  try { completion = JSON.parse(body); } catch { return { responseShape: 'invalid' }; }
  if (!Array.isArray(completion?.choices)) return { responseShape: 'invalid' };
  const choices = completion.choices.slice(0, 16);
  const finishReason = (value) => ['stop', 'length', 'tool_calls', 'content_filter'].includes(value) ? value : 'other';
  const contentType = (value) => value === undefined ? 'missing' : value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'string' ? 'string' : 'other';
  const allowedToolNames = new Set(['apply_repository_patch', 'inspect_git_diff', 'list_repository_tree', 'read_repository_file', 'report_blocker', 'run_profile_validation', 'search_repository']);
  const toolCallName = (toolCall) => allowedToolNames.has(toolCall?.function?.name) ? toolCall.function.name : 'other';
  return {
    choiceCount: choices.length,
    finishReasons: choices.map((choice) => finishReason(choice?.finish_reason)),
    toolCallCounts: choices.map((choice) => Math.min(Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls.length : 0, 16)),
    toolCallNames: choices.map((choice) => (Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls.slice(0, 16).map(toolCallName) : [])),
    contentTypes: choices.map((choice) => contentType(choice?.message?.content)),
    // A choice with no tool call and no text ends the conversation after a few repeats (an earlier run: four in a row). Generated
    // tokens with an empty answer mean the server swallowed what the model wrote (an unparseable tool call); none mean it
    // wrote nothing.
    emptyChoices: choices.filter((choice) => !(Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length)
      && (typeof choice?.message?.content !== 'string' || !choice.message.content.trim())).length,
    // A tool call cut off by the output limit reads as a final answer to OpenHands (an earlier run: the run "finished" after two edits).
    ...(choices.some((choice) => choice?.finish_reason === 'length' && typeof choice?.message?.content === 'string' && /<function=/.test(choice.message.content) && !/<\/function>/.test(choice.message.content)) ? { truncatedToolCall: true } : {}),
    ...(Number.isInteger(completion?.usage?.completion_tokens) ? { completionTokens: completion.usage.completion_tokens } : {}),
    ...(Number.isInteger(completion?.usage?.prompt_tokens) ? { promptTokens: completion.usage.prompt_tokens } : {}),
  };
}

// A tool call the output limit cut off reads as a final answer to OpenHands, which then ends the run (an earlier run and an earlier run: the coder
// tried to copy hundreds of lines of App.tsx as one find, to wrap the screen in a provider). The proxy asks the model again,
// out of OpenHands' sight, with what went wrong; OpenHands only ever sees the answer that follows.
const maximumTruncationCorrections = 2;
const truncationCorrection = [
  'Your last message was cut off by the output limit before the tool call finished, so nothing was applied.',
  'Send it again as a much smaller call: every find is one to three lines that occur exactly once in the file, and a long region takes several small replacements.',
  'To wrap existing code, replace only its first line and its last line with two small replacements. Never copy a whole block or function.',
].join(' ');

// Ollama parses a qwen3-coder tool call itself, and answers HTTP 500 "XML syntax error ... unexpected EOF" when the model's call is not
// well-formed (an earlier run: three in a row, two minutes into the run). The identical request fails the same way, so the proxy asks again with
// a correction and a different sample, out of OpenHands' sight.
const maximumParseCorrections = 3;
const parseCorrection = [
  'Your last tool call could not be parsed by the server, so nothing was applied.',
  'Send it again as one small call: a single replacement whose find is one to three lines, or append for text at the end of a file, and make sure every tag you open is closed.',
].join(' ');
const isUnparseableToolCall = (body) => /XML syntax error/.test(body);

function truncatedToolCallText(body) {
  let completion;
  try { completion = JSON.parse(body); } catch { return null; }
  const choice = completion?.choices?.[0];
  const content = choice?.message?.content;
  return choice?.finish_reason === 'length' && typeof content === 'string' && /<function=/.test(content) && !/<\/function>/.test(content) ? content : null;
}

/**
 * A reply that spent its whole output limit thinking and answered nothing: no tool call, no text, finish "length". To OpenHands that is a
 * final answer, so the run ends after a few of them with nothing written (story replays: five of ten failed attempts, each after
 * 8,000 tokens of reasoning on a parser's regular expression). Asked again with thinking off, the model acts at once.
 */
function exhaustedThinking(body) {
  let completion;
  try { completion = JSON.parse(body); } catch { return false; }
  const choice = completion?.choices?.[0];
  const content = choice?.message?.content;
  const reasoning = choice?.message?.reasoning ?? choice?.message?.reasoning_content;
  return choice?.finish_reason === 'length' && (typeof content !== 'string' || !content.trim()) && !(Array.isArray(choice?.message?.tool_calls) && choice.message.tool_calls.length)
    && typeof reasoning === 'string' && reasoning.length > 0;
}

function toolResultStub(content) {
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((part) => part?.text ?? '').join('') : '';
  const field = (name) => text.match(new RegExp(`"${name}"\\s*:\\s*("([^"]{1,200})"|\\d+)`))?.[2] ?? text.match(new RegExp(`"${name}"\\s*:\\s*(\\d+)`))?.[1];
  const path = field('path');
  const what = text.includes('"matches"') ? 'search' : text.includes('"diff"') ? 'diff' : text.includes('"commandId"') ? `validation ${field('commandId') ?? ''}`.trim()
    : path ? `read of ${path}${field('startLine') ? ` lines ${field('startLine')}-${field('endLine') ?? '?'}` : ''}` : 'tool result';
  // The outline of a long file is the model's map of it; losing it with the rest of an old read sent the model scanning the file in
  // windows again , so it stays in the stub.
  let outline = null;
  try { const parsed = JSON.parse(text); if (Array.isArray(parsed?.outline)) outline = parsed.outline.filter((line) => typeof line === 'string'); } catch { /* a cut or non-JSON result has none */ }
  const kept = outline?.length ? `. The file's outline stays: ${outline.join(' ').slice(0, 2000)}` : '';
  return `[ACP: earlier ${what} removed to save context; call the tool again if you need it${kept}]`;
}

/** Replaces large tool results with stubs until the request fits `trimToBytes`, superseded reads first and then the oldest; never touches the latest ones. */
export function trimToolHistory(input, { trimAboveBytes, trimToBytes, keepRecent = keptRecentToolResults }) {
  const size = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const before = size(input);
  if (before <= trimAboveBytes) return { input, trimmed: 0, before, after: before };
  const toolIndexes = input.messages.map((message, index) => (message.role === 'tool' ? index : -1)).filter((index) => index >= 0);
  const protectedFromTrim = toolIndexes.slice(0, Math.max(0, toolIndexes.length - keepRecent));
  // A read the model can no longer rely on goes first: the file was edited after it, or the same range was read again later. Dropping the
  // oldest results first instead threw away the reads of a large file that were still current, so the model read it again .
  const calls = new Map();
  const lastEdit = new Map();
  const lastRead = new Map();
  input.messages.forEach((message, index) => {
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) return;
    for (const call of message.tool_calls) {
      let args = {};
      try { args = JSON.parse(call?.function?.arguments ?? '{}') ?? {}; } catch { args = {}; }
      const path = typeof args.path === 'string' ? args.path : null;
      const info = { index, name: call?.function?.name, path, start: args.start_line ?? null };
      if (call?.id) calls.set(call.id, info);
      if (path && info.name === 'apply_repository_patch') lastEdit.set(path, index);
      if (path && info.name === 'read_repository_file') lastRead.set(`${path}@${info.start}`, index);
    }
  });
  const superseded = (toolIndex) => {
    const info = calls.get(input.messages[toolIndex].tool_call_id);
    if (!info || info.name !== 'read_repository_file' || !info.path) return false;
    return (lastEdit.get(info.path) ?? -1) > info.index || (lastRead.get(`${info.path}@${info.start}`) ?? -1) > info.index;
  };
  const candidates = [...protectedFromTrim.filter(superseded), ...protectedFromTrim.filter((index) => !superseded(index))];
  const messages = [...input.messages];
  let after = before;
  let trimmed = 0;
  for (const index of candidates) {
    if (after <= trimToBytes) break;
    const original = messages[index];
    if (Buffer.byteLength(JSON.stringify(original.content ?? ''), 'utf8') < 600) continue;
    const stub = toolResultStub(original.content);
    after -= Buffer.byteLength(JSON.stringify(original.content), 'utf8') - Buffer.byteLength(JSON.stringify(stub), 'utf8');
    messages[index] = { ...original, content: stub };
    trimmed += 1;
  }
  // Old edit payloads next: an edit's replacement text rides in the assistant message that made it and never shrank, so after two
  // dozen edits the request outgrew the byte cap even with every old result stubbed (an earlier run: 263,016 bytes against 262,144).
  const callIndexes = messages.map((message, index) => (message.role === 'assistant' && Array.isArray(message.tool_calls) ? index : -1)).filter((index) => index >= 0);
  let compactedCalls = 0;
  for (const index of callIndexes.slice(0, Math.max(0, callIndexes.length - keepRecent))) {
    if (after <= trimToBytes) break;
    const message = messages[index];
    const calls = message.tool_calls.map((call) => {
      const text = call?.function?.arguments;
      if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') < 1200) return call;
      let path;
      try { path = JSON.parse(text)?.path; } catch { path = undefined; }
      const stub = JSON.stringify({ ...(typeof path === 'string' && path.length < 200 ? { path } : {}), note: 'earlier call omitted to save context; it was applied as written' });
      after -= Buffer.byteLength(text, 'utf8') - Buffer.byteLength(stub, 'utf8');
      compactedCalls += 1;
      return { ...call, function: { ...call.function, arguments: stub } };
    });
    messages[index] = { ...message, tool_calls: calls };
  }
  return { input: { ...input, messages }, trimmed: trimmed + compactedCalls, before, after: size({ ...input, messages }) };
}

/**
 * Trimming with memory, for a model whose prompt cache matters. Ollama reuses the cached start of a conversation only while that start is
 * byte-identical, and the trimmer used to recompute every request from the untrimmed history: each turn stubbed a few more old results near
 * the beginning, so the cache was thrown away and the whole prompt was read again. On a 256k context that is 100k+ tokens, about 150
 * seconds a time, and one request in six took that long (an earlier run spent 85 of its 120 minutes in 34 such requests). Once a result is stubbed
 * it now stays stubbed with the identical text, and a new batch is added only when the history, with the remembered stubs applied, again
 * passes the threshold.
 */
export function createHistoryTrimmer() {
  const stubs = new Map();
  const compacted = new Map();
  return function trim(input, budgets) {
    const remembered = { ...input, messages: input.messages.map((message) => {
      if (message.role === 'tool' && stubs.has(message.tool_call_id)) return { ...message, content: stubs.get(message.tool_call_id) };
      if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.some((call) => compacted.has(call.id))) {
        return { ...message, tool_calls: message.tool_calls.map((call) => (compacted.has(call.id) ? { ...call, function: { ...call.function, arguments: compacted.get(call.id) } } : call)) };
      }
      return message;
    }) };
    const result = trimToolHistory(remembered, budgets);
    result.input.messages.forEach((message, index) => {
      const before = remembered.messages[index];
      if (message === before) return;
      if (message.role === 'tool') stubs.set(message.tool_call_id, message.content);
      else if (message.role === 'assistant') message.tool_calls.forEach((call, position) => { if (call.function.arguments !== before.tool_calls[position].function.arguments) compacted.set(call.id, call.function.arguments); });
    });
    return { ...result, remembered: stubs.size + compacted.size };
  };
}

async function completionPayload(request, { model, maxOutputTokens, provider, contextScale = 1, loadedContextTokens = null, trimHistory = null }) {
  const source = await request.text();
  if (Buffer.byteLength(source, 'utf8') > maximumParsedRequestBytes) return { reason: 'request_too_large', requestBytes: Buffer.byteLength(source, 'utf8'), maximumBytes: Math.round(maximumRequestBytes * contextScale) };
  let input;
  try { input = JSON.parse(source); } catch { return { reason: 'invalid_json' }; }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { reason: 'envelope' };
  if (normalizeModel(input.model) !== model) return { reason: 'model' };
  if (!Array.isArray(input.messages) || input.messages.length > maximumConversationMessages) return { reason: 'messages', messageCount: Array.isArray(input.messages) ? input.messages.length : 0, maximumMessages: maximumConversationMessages };
  for (const message of input.messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return { reason: 'message' };
    if (!['system', 'user', 'assistant', 'tool'].includes(message.role)) return { reason: 'role' };
    const assistantToolCall = message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length <= 16;
    if (typeof message.content !== 'string' && !Array.isArray(message.content) && !((message.content === null || message.content === undefined) && assistantToolCall)) return { reason: 'content', ...messageShape(message) };
    if (message.role === 'assistant' && message.tool_calls !== undefined && !assistantToolCall) return { reason: 'tool_calls' };
    if (message.role === 'tool' && typeof message.tool_call_id !== 'string') return { reason: 'tool_call_id' };
  }
  const base = historyBudgets[provider];
  const requestCap = Math.round(maximumRequestBytes * contextScale);
  // Up to 64k tokens: the fixed budgets. Above that the thresholds follow the loaded context, trimming late (85%) and deep (to 45%) so a trim,
  // which costs a full re-read of the prompt, happens rarely.
  const contextBytes = Number.isInteger(loadedContextTokens) ? loadedContextTokens * bytesPerContextToken : 0;
  const budgets = contextScale > 1 && contextBytes > 0
    ? { trimAboveBytes: Math.round(contextBytes * 0.85), trimToBytes: Math.round(contextBytes * 0.45) }
    : { trimAboveBytes: Math.round(base.trimAboveBytes * contextScale), trimToBytes: Math.round(base.trimToBytes * contextScale) };
  const history = trimHistory ? trimHistory(input, budgets) : trimToolHistory(input, budgets);
  if (history.trimmed) console.info(JSON.stringify({ event: 'openhands_proxy_history_trimmed', toolResults: history.trimmed, bytesBefore: history.before, bytesAfter: history.after }));
  input = history.input;
  if (history.after > requestCap) return { reason: 'request_too_large', requestBytes: history.after, maximumBytes: requestCap };
  const requestedTokens = input.max_completion_tokens ?? (provider === 'ollama' ? input.max_tokens : undefined);
  return { payload: {
    model,
    clientRequestedStream: input.stream === true,
    store: false,
    max_completion_tokens: Math.min(Number.isInteger(requestedTokens) && requestedTokens > 0 ? requestedTokens : maxOutputTokens, maxOutputTokens),
    messages: input.messages.map(({ role, content, tool_calls: toolCalls, tool_call_id: toolCallId }) => ({
      role,
      ...(content !== undefined ? { content } : {}),
      ...(role === 'assistant' && Array.isArray(toolCalls) ? { tool_calls: toolCalls.slice(0, 16) } : {}),
      ...(role === 'tool' ? { tool_call_id: toolCallId } : {}),
    })),
    ...(Array.isArray(input.tools) ? { tools: input.tools.slice(0, 16) } : {}),
    ...(input.tool_choice ? { tool_choice: input.tool_choice } : {}),
  } };
}

/** An OpenAI-compatible, single-route model proxy for one OpenHands run. */
export function createOpenHandsModelProxy({ reasoningEffort = null, evalModels = [], hostedContextTokens = null, sessionToken, modelAccessKey, model, maxOutputTokens, provider = 'digitalocean', ollamaBaseUrl = 'http://127.0.0.1:11434', providerTimeoutMs = provider === 'ollama' ? defaultOllamaTimeoutMs : defaultProviderTimeoutMs, minimumContextTokens = minimumOllamaContextTokens, providerRetryDelayMs = defaultProviderRetryDelayMs, fetchImpl = fetch } = {}) {
  if (typeof sessionToken !== 'string' || sessionToken.length < 32) throw new Error('openhands_proxy_session_invalid');
  if (!['digitalocean', 'ollama'].includes(provider)) throw new Error('openhands_proxy_provider_invalid');
  let providerUrl = cloudProviderUrl;
  if (provider === 'ollama') {
    let url;
    try { url = new URL(ollamaBaseUrl); } catch { throw new Error('openhands_proxy_ollama_url_invalid'); }
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', 'host.docker.internal'].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('openhands_proxy_ollama_url_invalid');
    providerUrl = new URL('/v1/chat/completions', url).href;
  }
  if (provider === 'digitalocean' && (typeof modelAccessKey !== 'string' || modelAccessKey.length < 1)) throw new Error('openhands_proxy_model_credential_invalid');
  if (typeof model !== 'string' || !((provider === 'ollama' ? localModels : supportedCanaryModels).has(model) || (provider === 'digitalocean' && evalModels.includes(model)))) throw new Error('openhands_proxy_model_invalid');
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 16_000) throw new Error('openhands_proxy_token_ceiling_invalid');
  if (!Number.isInteger(providerTimeoutMs) || providerTimeoutMs < 1_000 || providerTimeoutMs > (provider === 'ollama' ? maximumOllamaTimeoutMs : 120_000)) throw new Error('openhands_proxy_provider_timeout_invalid');
  if (!Number.isInteger(minimumContextTokens) || minimumContextTokens < 1) throw new Error('openhands_proxy_context_invalid');
  // How hard the local model may think on every turn. Unset leaves the model's own default (thinking on, bounded only by the output ceiling: in
  // an earlier run half the turns generated over 700 tokens and one in four over 2,000 before acting, at about 50 tokens a second).
  if (reasoningEffort !== null && !['none', 'low', 'medium', 'high'].includes(reasoningEffort)) throw new Error('openhands_proxy_reasoning_effort_invalid');
  const ollamaStatusUrl = provider === 'ollama' ? new URL('/api/ps', providerUrl).href : null;
  // Checked once, after the first local answer has loaded the model: a loaded context below the minimum fails the run with
  // that reason instead of letting the conversation be silently cut later.
  let contextCheck = provider === 'ollama' ? 'pending' : 'not_applicable';
  let contextShortfall = null;
  let loadedContextTokens = provider === 'digitalocean' ? hostedContextTokens : null;
  const trimHistory = createHistoryTrimmer();
  async function checkLoadedContext() {
    contextCheck = 'done';
    try {
      const status = await (await fetchImpl(ollamaStatusUrl, { signal: AbortSignal.timeout(10_000) })).json();
      const loaded = (status?.models ?? []).find((entry) => entry?.name === model || entry?.model === model)?.context_length;
      if (!Number.isInteger(loaded)) { console.info(JSON.stringify({ event: 'openhands_proxy_local_context_unknown' })); return; }
      loadedContextTokens = loaded;
      console.info(JSON.stringify({ event: 'openhands_proxy_local_context', loadedContextTokens: loaded, minimumContextTokens }));
      if (loaded < minimumContextTokens) contextShortfall = { loadedContextTokens: loaded, minimumContextTokens };
    } catch {
      console.info(JSON.stringify({ event: 'openhands_proxy_local_context_unknown' }));
    }
  }
  if (!Number.isInteger(providerRetryDelayMs) || providerRetryDelayMs < 0 || providerRetryDelayMs > 10_000) throw new Error('openhands_proxy_provider_retry_delay_invalid');
  return Object.freeze({
    async handle(request) {
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/chat/completions') return error(404, 'openhands_proxy_endpoint_forbidden');
      const authorization = request.headers.get('authorization') ?? '';
      if (!sameToken(authorization.replace(/^Bearer\s+/i, ''), sessionToken)) return error(401, 'openhands_proxy_unauthorized');
      if (contextShortfall) return error(409, 'openhands_proxy_local_context_too_small', { reason: 'local_context_too_small', ...contextShortfall });
      const contextScale = Number.isInteger(loadedContextTokens) ? Math.min(maximumContextScale, Math.max(1, loadedContextTokens / minimumOllamaContextTokens)) : 1;
      const { payload, reason, ...diagnostic } = await completionPayload(request, { model, maxOutputTokens, provider, contextScale, loadedContextTokens, trimHistory });
      if (!payload) {
        console.info(JSON.stringify({ event: 'openhands_proxy_request_rejected', reason, ...diagnostic }));
        return error(400, 'openhands_proxy_request_invalid', { reason, ...diagnostic });
      }
      const { clientRequestedStream, ...providerPayload } = payload;
      if (provider === 'ollama') {
        providerPayload.max_tokens = providerPayload.max_completion_tokens;
        delete providerPayload.max_completion_tokens;
        delete providerPayload.store;
        providerPayload.stream = false;
        if (reasoningEffort) providerPayload.reasoning_effort = reasoningEffort;
      }
      for (let attempt = 1; attempt <= maximumProviderAttempts; attempt += 1) {
        let response;
        let body;
        try {
          response = await fetchImpl(providerUrl, { method: 'POST', headers: { ...(provider === 'digitalocean' ? { authorization: `Bearer ${modelAccessKey}` } : {}), 'content-type': 'application/json' }, body: JSON.stringify(providerPayload), signal: AbortSignal.timeout(providerTimeoutMs) });
          body = await response.text();
        } catch (failure) {
          if (provider === 'ollama' && failure?.name === 'TimeoutError') {
            console.info(JSON.stringify({ event: 'openhands_proxy_provider_timeout', attempt, timeoutMs: providerTimeoutMs }));
            return error(504, 'openhands_proxy_provider_timeout', { reason: 'local_model_timeout', timeoutMs: providerTimeoutMs });
          }
          const retryScheduled = attempt < maximumProviderAttempts;
          console.info(JSON.stringify({ event: 'openhands_proxy_provider_unavailable', attempt, maximumAttempts: maximumProviderAttempts, retryScheduled }));
          if (retryScheduled) { await wait(providerRetryDelayMs); continue; }
          return error(502, 'openhands_proxy_provider_unavailable');
        }
        if (provider === 'ollama' && !response.ok && response.status === 500 && isUnparseableToolCall(body)) {
          for (let correction = 1; correction <= maximumParseCorrections; correction += 1) {
            console.info(JSON.stringify({ event: 'openhands_proxy_unparseable_call_retried', correction, maximumCorrections: maximumParseCorrections }));
            try {
              const retried = await fetchImpl(providerUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(providerTimeoutMs),
                body: JSON.stringify({ ...providerPayload, temperature: Math.min(1, 0.2 + 0.3 * correction), messages: [...providerPayload.messages, { role: 'user', content: parseCorrection }] }) });
              const retriedBody = await retried.text();
              response = retried; body = retriedBody;
              if (retried.ok || !isUnparseableToolCall(retriedBody)) break;
            } catch { break; }
          }
        }
        const rejectionCategory = response.ok ? undefined : providerRejectionCategory(body);
        const providerRetryAfter = response.status === 429 ? retryAfterSeconds(response.headers.get('retry-after')) : undefined;
        const retryAfter = response.status === 429 ? (providerRetryAfter ?? fallbackRateLimitRetryAfterSeconds) : undefined;
        const retryScheduled = retryableProviderStatus(response.status) && attempt < maximumProviderAttempts;
        console.info(JSON.stringify({ event: 'openhands_proxy_provider_response', status: response.status, stream: clientRequestedStream, attempt, maximumAttempts: maximumProviderAttempts, ...(response.ok ? providerResponseShape(body) : providerErrorMetadata(body)), ...(rejectionCategory ? { rejectionCategory } : {}), ...(retryAfter ? { retryAfterSeconds: retryAfter, retryAfterSource: providerRetryAfter ? 'provider' : 'fallback' } : {}), ...(retryScheduled ? { retryScheduled: true } : {}) }));
        if (retryScheduled) { await wait(providerRetryDelayMs); continue; }
        if (Buffer.byteLength(body, 'utf8') > maximumRequestBytes) return error(502, 'openhands_proxy_provider_response_invalid');
        if (provider === 'ollama' && response.ok && contextCheck === 'pending') await checkLoadedContext();
        if (provider === 'ollama' && response.ok) {
          for (let correction = 1; correction <= maximumTruncationCorrections; correction += 1) {
            const cut = truncatedToolCallText(body);
            if (cut === null) break;
            console.info(JSON.stringify({ event: 'openhands_proxy_truncated_call_retried', correction, maximumCorrections: maximumTruncationCorrections }));
            try {
              const retried = await fetchImpl(providerUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(providerTimeoutMs),
                body: JSON.stringify({ ...providerPayload, messages: [...providerPayload.messages, { role: 'assistant', content: `${cut.slice(0, 400)}\n[cut off by the output limit]` }, { role: 'user', content: truncationCorrection }] }) });
              const retriedBody = await retried.text();
              if (!retried.ok || Buffer.byteLength(retriedBody, 'utf8') > maximumRequestBytes) break;
              body = retriedBody;
            } catch { break; }
          }
        }
        if (provider === 'ollama' && response.ok && exhaustedThinking(body)) {
          console.info(JSON.stringify({ event: 'openhands_proxy_thinking_exhausted_retried' }));
          try {
            const retried = await fetchImpl(providerUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(providerTimeoutMs),
              body: JSON.stringify({ ...providerPayload, reasoning_effort: 'none' }) });
            const retriedBody = await retried.text();
            if (retried.ok && Buffer.byteLength(retriedBody, 'utf8') <= maximumRequestBytes) body = retriedBody;
          } catch { /* the answer already in hand stands */ }
        }
        if (provider === 'ollama' && response.ok) {
          const recovery = recoverTextToolCalls(body, providerPayload.tools);
          if (recovery.recovered) {
            console.info(JSON.stringify({ event: 'openhands_proxy_text_tool_calls_recovered', count: recovery.recovered }));
            body = recovery.body;
          }
        }
        if (clientRequestedStream && response.ok) {
          const stream = asStreamingResponse(body, model);
          if (!stream) return error(502, 'openhands_proxy_provider_response_invalid');
          return new Response(stream, { status: response.status, headers: { 'content-type': 'text/event-stream' } });
        }
        return new Response(body, { status: response.status, headers: { 'content-type': response.headers.get('content-type') ?? 'application/json; charset=utf-8', ...(retryAfter ? { 'retry-after': String(retryAfter) } : {}) } });
      }
      return error(502, 'openhands_proxy_provider_unavailable');
    },
  });
}
