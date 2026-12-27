function safeIdentifier(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
  return normalized || null;
}

function inferenceFailure(status, payload) {
  const providerError = payload?.error;
  const identifiers = [providerError?.type, providerError?.code, providerError?.param]
    .map(safeIdentifier)
    .filter(Boolean);
  return new Error(['digitalocean_inference', status, ...identifiers].join('_'));
}

// Used by every model call that does not carry a plan policy: transport drops and transient provider statuses are
// retried with exponential backoff; a timeout is never retried (it would double a slow stage).
const defaultRequestPolicy = {
  requestTimeoutMs: 90000,
  maximumAttempts: 3,
  baseRetryDelayMs: 1000,
  maximumRetryDelayMs: 15000,
  retryableStatusCodes: [429, 500, 502, 503, 504],
};

const maximumStreamedCharacters = 1_000_000;

/**
 * Reassembles a chat-completions event stream into the non-streaming payload shape. Reasoning text is dropped;
 * only the answer content, forced tool-call arguments, the finish reason and the usage chunk are kept. A stream that ends without a finish
 * reason or carries malformed events is invalid, never partially accepted.
 */
async function readCompletionStream(response, progress = { characters: 0 }, { signal = null, onActivity = () => {} } = {}) {
  // The rule that was broken travels as a short code so a rare provider glitch can be told apart, never the provider's text.
  const invalid = (problem) => Object.assign(new Error('digitalocean_inference_stream_invalid'), { code: 'STREAM_INVALID', streamProblem: problem });
  if (!response.body) throw invalid('no_body');
  const decoder = new TextDecoder();
  let pending = '';
  let content = '';
  const toolCalls = [];
  let argumentCharacters = 0;
  let finishReason = null;
  let usage = null;
  let done = false;
  const consume = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (data === '[DONE]') { done = true; return; }
    let event;
    try { event = JSON.parse(data); } catch { throw invalid('bad_json'); }
    if (event?.error) throw invalid('provider_error_event');
    const choice = event?.choices?.[0];
    if (typeof choice?.delta?.content === 'string') {
      content += choice.delta.content;
      progress.characters = content.length;
      if (content.length > maximumStreamedCharacters) throw invalid('too_long');
    }
    for (const delta of Array.isArray(choice?.delta?.tool_calls) ? choice.delta.tool_calls : []) {
      const index = Number.isInteger(delta?.index) && delta.index >= 0 && delta.index < 8 ? delta.index : null;
      if (index === null) throw invalid('tool_call_index');
      const call = toolCalls[index] ??= { id: null, type: 'function', function: { name: '', arguments: '' } };
      if (typeof delta.id === 'string') call.id = delta.id;
      if (typeof delta.function?.name === 'string') call.function.name += delta.function.name;
      if (typeof delta.function?.arguments === 'string') {
        call.function.arguments += delta.function.arguments;
        argumentCharacters += delta.function.arguments.length;
        progress.characters = content.length + argumentCharacters;
        if (progress.characters > maximumStreamedCharacters) throw invalid('too_long');
      }
    }
    if (typeof choice?.finish_reason === 'string') finishReason = choice.finish_reason;
    if (event?.usage && typeof event.usage === 'object') usage = event.usage;
  };
  // Read chunk by chunk so a watchdog abort ends the wait even if the body stream does not react to the abort.
  const iterator = response.body[Symbol.asyncIterator]();
  const aborted = signal ? new Promise((_, reject) => { signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }); }) : null;
  for (;;) {
    const step = await (aborted ? Promise.race([iterator.next(), aborted]) : iterator.next());
    if (step.done) break;
    onActivity();
    const bytes = step.value;
    pending += decoder.decode(bytes, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) consume(line.trimEnd());
  }
  pending += decoder.decode();
  if (pending.trim()) consume(pending.trim());
  if (finishReason === null) throw invalid('no_finish_reason');
  const calls = toolCalls.filter(Boolean);
  return { choices: [{ message: { role: 'assistant', content, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: finishReason }], ...(usage ? { usage } : {}) };
}

function wait(milliseconds) {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function retryDelay(response, attempt, policy) {
  const retryAfterSeconds = Number(response.headers?.get?.('retry-after'));
  if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
    return Math.min(retryAfterSeconds * 1000, policy.maximumRetryDelayMs);
  }
  return Math.min(policy.baseRetryDelayMs * 2 ** (attempt - 1), policy.maximumRetryDelayMs);
}

function providerUsage(payload) {
  const inputTokens = payload.usage?.prompt_tokens ?? payload.usage?.input_tokens ?? 0;
  const outputTokens = payload.usage?.completion_tokens ?? payload.usage?.output_tokens ?? 0;
  const reasoningTokens = payload.usage?.completion_tokens_details?.reasoning_tokens ?? payload.usage?.output_tokens_details?.reasoning_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    totalTokens: payload.usage?.total_tokens ?? inputTokens + outputTokens,
  };
}

function normalizedStructuredOutput(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || typeof value.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value.name)
    || typeof value.description !== 'string' || value.description.length < 1 || value.description.length > 500
    || !value.schema || typeof value.schema !== 'object' || Array.isArray(value.schema)
    || value.schema.type !== 'object') {
    throw new Error('digitalocean_structured_output_configuration_invalid');
  }
  let encodedSchema;
  try { encodedSchema = JSON.stringify(value.schema); } catch { throw new Error('digitalocean_structured_output_configuration_invalid'); }
  if (Buffer.byteLength(encodedSchema, 'utf8') > 32 * 1024) throw new Error('digitalocean_structured_output_configuration_invalid');
  return { name: value.name, description: value.description, schema: value.schema };
}

function exactJsonObject(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value.trim());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  } catch { return null; }
  return value.trim();
}

function encodedJsonObject(value) {
  if (typeof value === 'string') return exactJsonObject(value);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try { return JSON.stringify(value); } catch { return null; }
}

function exactJsonCodeFenceObject(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const match = /^```json[\t ]*\r?\n([\s\S]+?)\r?\n```$/i.exec(value.trim());
  return match ? exactJsonObject(match[1]) : null;
}

function structuredArguments(message, structuredOutput) {
  const calls = message?.tool_calls;
  const call = Array.isArray(calls) && calls.length === 1 ? calls[0] : null;
  const args = call?.type === 'function' && call.function?.name === structuredOutput.name ? call.function.arguments : null;
  return encodedJsonObject(args);
}

function exactStructuredContent(message) {
  if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) return null;
  return exactJsonObject(message?.content) ?? exactJsonCodeFenceObject(message?.content);
}

function outputFailure(reason, { usage, model, role, startedAt }) {
  const error = new Error(reason);
  error.safeUsage = usage;
  error.model = model;
  error.role = role;
  error.latencyMs = Date.now() - startedAt;
  return error;
}

export class DigitalOceanModelGateway {
  constructor({ modelAccessKey, fetchImpl = fetch }) {
    this.modelAccessKey = modelAccessKey;
    this.fetch = fetchImpl;
  }

  async createDraft({ model, role, instructions, input, maxOutputTokens, reasoningEffort, requestPolicy = defaultRequestPolicy, structuredOutput: requestedStructuredOutput = null }) {
    const startedAt = Date.now();
    const policy = { ...defaultRequestPolicy, ...requestPolicy };
    const structuredOutput = normalizedStructuredOutput(requestedStructuredOutput);
    // A long non-streaming call holds a silent connection that the network can reset (UND_ERR_SOCKET); a stream keeps bytes flowing.
    // Forced tool calls (the panel's synthesizer and evaluator) stream too: they are the longest silent calls.
    const streaming = policy.stream === true;
    for (let attempt = 1; attempt <= policy.maximumAttempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), policy.requestTimeoutMs);
      // A stalled stream (accepted but silent: no response, or a gap between chunks) is aborted early and retried like a
      // dropped connection; a healthy 120B stage answers in seconds, a stuck one otherwise burns minutes until the socket dies.
      const stallMs = streaming && Number.isInteger(policy.streamStallTimeoutMs) ? policy.streamStallTimeoutMs : 0;
      let stalled = false;
      let stallTimer = null;
      const armStall = () => {
        if (!stallMs) return;
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => { stalled = true; controller.abort(); }, stallMs);
      };
      armStall();
      let response;
      let payload;
      const attemptStartedAt = Date.now();
      const streamProgress = { characters: 0 };
      try {
        response = await this.fetch('https://inference.do-ai.run/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${this.modelAccessKey}`, 'content-type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model,
            store: false,
            ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
            max_completion_tokens: maxOutputTokens,
            ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
            messages: [
              { role: 'system', content: instructions },
              { role: 'user', content: input },
            ],
            ...(structuredOutput ? {
              tools: [{ type: 'function', function: { name: structuredOutput.name, description: structuredOutput.description, parameters: structuredOutput.schema } }],
              tool_choice: { type: 'function', function: { name: structuredOutput.name } },
            } : {}),
          }),
        });
        if (streaming && response.ok) {
          payload = await readCompletionStream(response, streamProgress, { signal: controller.signal, onActivity: armStall });
        } else {
          try {
            payload = await response.json();
          } catch {
            throw new Error(`digitalocean_inference_${response.status}_invalid_json`);
          }
        }
      } catch (error) {
        if (!stalled && (controller.signal.aborted || error.name === 'AbortError')) throw new Error('digitalocean_inference_timeout');
        // A stream that ends early or carries a bad event is a provider glitch with no result, retried like a dropped connection.
        const invalidStream = error.message === 'digitalocean_inference_stream_invalid';
        if (!stalled && !invalidStream && error.message?.startsWith('digitalocean_inference_')) throw error;
        // A dropped connection (for example a reused socket the provider closed) carries no result, so it is retried within the plan's attempt limit like a retryable status. Only the safe code surfaces, never the provider error text.
        if (attempt < policy.maximumAttempts) { await wait(Math.min(policy.baseRetryDelayMs * 2 ** (attempt - 1), policy.maximumRetryDelayMs)); continue; }
        const failure = new Error('digitalocean_inference_transport_failed');
        // Numbers only, so a dropped connection can be told apart: before any byte, mid-stream, or after a long wait.
        failure.transportDiagnostics = { attempts: attempt, streamed: streaming, stalled, ...(invalidStream ? { streamProblem: error.streamProblem } : {}), receivedCharacters: streamProgress.characters, attemptElapsedMs: Date.now() - attemptStartedAt, totalElapsedMs: Date.now() - startedAt };
        const networkCode = stalled ? 'STREAM_STALLED' : error.cause?.code ?? error.code;
        if (typeof networkCode === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(networkCode)) failure.transportCode = networkCode;
        throw failure;
      } finally {
        clearTimeout(timeout);
        clearTimeout(stallTimer);
      }
      if (!response.ok) {
        const failure = inferenceFailure(response.status, payload);
        const retryable = policy.retryableStatusCodes.includes(response.status) && attempt < policy.maximumAttempts;
        if (!retryable) throw failure;
        await wait(retryDelay(response, attempt, policy));
        continue;
      }
      const message = payload.choices?.[0]?.message;
      const usage = providerUsage(payload);
      const finishReason = safeIdentifier(payload.choices?.[0]?.finish_reason);
      if (finishReason === 'length') {
        const error = new Error('digitalocean_inference_output_truncated');
        error.safeUsage = usage;
        error.finishReason = finishReason;
        error.model = model;
        error.role = role;
        error.latencyMs = Date.now() - startedAt;
        throw error;
      }
      const content = message?.content;
      const output = structuredOutput
        ? structuredArguments(message, structuredOutput) ?? exactStructuredContent(message)
        : (typeof content === 'string' ? content.trim() : null);
      if (!output) throw outputFailure(structuredOutput ? 'digitalocean_inference_structured_output_invalid' : 'digitalocean_inference_empty_output', { usage, model, role, startedAt });
      return { output, usedTokens: usage.totalTokens, ...usage, latencyMs: Date.now() - startedAt, model, role };
    }
    throw new Error('digitalocean_inference_attempts_exhausted');
  }
}
