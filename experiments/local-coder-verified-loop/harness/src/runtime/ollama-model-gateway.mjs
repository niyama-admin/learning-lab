/**
 * A local model gateway for the direct workflow's planner (ACP-333): the same createDraft contract as the DigitalOcean
 * gateway, served by Ollama on the operator's machine. Ollama could not parse qwen3-coder's tool calls for the plan's
 * nested schema (HTTP 500), so structured output uses Ollama's native schema-constrained `format`; plain drafts are
 * ordinary chat. Only a plain-http loopback or Docker host address is accepted, as for the OpenHands model proxy.
 */

const allowedHosts = new Set(['127.0.0.1', 'localhost', 'host.docker.internal']);

export function validatedOllamaBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('ollama_base_url_invalid'); }
  if (url.protocol !== 'http:' || !allowedHosts.has(url.hostname) || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error('ollama_base_url_invalid');
  }
  return url.origin;
}

function wait(milliseconds) {
  return milliseconds > 0 ? new Promise((resolve) => setTimeout(resolve, milliseconds)) : Promise.resolve();
}

export class OllamaModelGateway {
  // A structured answer (the direct planner's plan) is sampled at a low temperature. Six replays of an earlier run's planner at Ollama's
  // default kept the first answer through the repair: 3 of 6 plans valid, every miss the same missing test. At 0.2, five of
  // six first answers missed and all five were repaired: 6 of 6 valid. Plain drafts keep the model's own sampling.
  constructor({ baseUrl = 'http://host.docker.internal:11434', contextTokens = 65536, structuredTemperature = 0.2, fetchImpl = fetch } = {}) {
    if (typeof structuredTemperature !== 'number' || !(structuredTemperature >= 0 && structuredTemperature <= 1)) throw new Error('ollama_structured_temperature_invalid');
    this.structuredTemperature = structuredTemperature;
    this.baseUrl = validatedOllamaBaseUrl(baseUrl);
    this.contextTokens = contextTokens;
    this.fetch = fetchImpl;
  }

  async createDraft({ model, role, instructions, input, maxOutputTokens, requestPolicy = {}, structuredOutput = null }) {
    const startedAt = Date.now();
    const attempts = Number.isInteger(requestPolicy.maximumAttempts) && requestPolicy.maximumAttempts > 0 ? requestPolicy.maximumAttempts : 2;
    const timeoutMs = Number.isInteger(requestPolicy.requestTimeoutMs) ? requestPolicy.requestTimeoutMs : 600_000;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let response;
      let payload;
      try {
        response = await this.fetch(`${this.baseUrl}/api/chat`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({
            model, stream: false,
            ...(structuredOutput ? { format: structuredOutput.schema } : {}),
            options: { num_ctx: this.contextTokens, num_predict: maxOutputTokens, ...(structuredOutput ? { temperature: this.structuredTemperature } : {}) },
            messages: [{ role: 'system', content: instructions }, { role: 'user', content: input }],
          }),
        });
        payload = await response.json().catch(() => null);
      } catch (error) {
        clearTimeout(timer);
        if (controller.signal.aborted) throw new Error('ollama_inference_timeout');
        if (attempt < attempts) { await wait((requestPolicy.baseRetryDelayMs ?? 1000) * attempt); continue; }
        const failure = new Error('ollama_inference_transport_failed');
        const code = error?.cause?.code ?? error?.code;
        if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(code)) failure.transportCode = code;
        throw failure;
      }
      clearTimeout(timer);
      if (!response.ok || !payload || payload.error) {
        if (response.status >= 500 && attempt < attempts) { await wait((requestPolicy.baseRetryDelayMs ?? 1000) * attempt); continue; }
        throw new Error(`ollama_inference_${response.status ?? 'invalid'}`);
      }
      const inputTokens = payload.prompt_eval_count ?? 0;
      const outputTokens = payload.eval_count ?? 0;
      const usage = { inputTokens, outputTokens, reasoningTokens: 0, totalTokens: inputTokens + outputTokens };
      if (payload.done_reason === 'length') {
        const error = new Error('ollama_inference_output_truncated');
        error.safeUsage = usage;
        throw error;
      }
      const content = typeof payload.message?.content === 'string' ? payload.message.content.trim() : '';
      if (!content) throw new Error(structuredOutput ? 'ollama_inference_structured_output_invalid' : 'ollama_inference_empty_output');
      if (structuredOutput) {
        try {
          const parsed = JSON.parse(content);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        } catch {
          const error = new Error('ollama_inference_structured_output_invalid');
          error.safeUsage = usage;
          throw error;
        }
      }
      return { output: content, usedTokens: usage.totalTokens, ...usage, latencyMs: Date.now() - startedAt, model, role };
    }
    throw new Error('ollama_inference_attempts_exhausted');
  }
}

/**
 * One createDraft for every role: a model whose catalog provider is `ollama` goes to the local gateway, anything else to
 * the hosted one. A local model the catalog does not know never falls through to the hosted provider.
 */
export function createModelGatewayRouter({ hosted, local = null, catalog }) {
  return {
    async createDraft(request) {
      const provider = catalog?.[request.model]?.provider;
      if (provider === 'ollama') {
        if (!local) throw new Error('ollama_gateway_not_configured');
        return local.createDraft(request);
      }
      if (!hosted) throw new Error('hosted_gateway_not_configured');
      return hosted.createDraft(request);
    },
  };
}

export const isLocalModel = (catalog, model) => catalog?.[model]?.provider === 'ollama';
