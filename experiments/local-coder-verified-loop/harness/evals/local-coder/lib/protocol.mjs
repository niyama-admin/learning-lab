import { checkToolCall } from './schema-check.mjs';

const trimOneNewline = (text) => (typeof text === 'string' ? text.replace(/\n$/, '') : text);
const trimEdgeNewlines = (text) => (typeof text === 'string' ? text.replace(/^\n+/, '').replace(/\n+$/, '') : text);
const parseArguments = (call) => {
  try { return typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function.arguments; } catch { return null; }
};

/**
 * Judges one model answer against a case's expectation. A sample passes only when the server answered 200, every call parses as JSON
 * and satisfies its tool's schema, and the case's own check holds. The parts are returned separately so a report can say whether a
 * model fails on JSON validity, on schema, or on reproducing the text exactly.
 */
export function evaluateCase({ expect, tools, status, message }) {
  const notes = [];
  if (status !== 200) return { pass: false, jsonValid: false, schemaValid: false, exact: false, calls: 0, notes: [`HTTP ${status}`] };
  const calls = message?.tool_calls ?? [];
  const content = typeof message?.content === 'string' ? message.content : '';
  const parsed = calls.map(parseArguments);
  const jsonValid = parsed.every((args) => args !== null);
  if (!jsonValid) notes.push('a call has arguments that are not valid JSON');
  const schemaProblems = calls.flatMap((call) => checkToolCall(tools, call));
  const schemaValid = jsonValid && schemaProblems.length === 0;
  notes.push(...schemaProblems.slice(0, 3));
  const within = (count) => count >= (expect.calls?.min ?? 0) && count <= (expect.calls?.max ?? Infinity);
  let exact = within(calls.length);
  if (!exact) notes.push(`expected ${expect.calls?.min ?? 0} to ${expect.calls?.max ?? 'any'} call(s), got ${calls.length}`);
  if (expect.tool && calls.some((call) => call.function?.name !== expect.tool)) { exact = false; notes.push(`expected only ${expect.tool}`); }
  if (exact && calls.length) {
    const args = parsed[0] ?? {};
    for (const [key, value] of Object.entries(expect.args ?? {})) if (args[key] !== value) { exact = false; notes.push(`${key} was ${JSON.stringify(args[key])}`); }
    if (expect.pathsWithin && !parsed.every((entry) => expect.pathsWithin.includes(entry?.path))) { exact = false; notes.push('a path outside the named files'); }
    if (expect.replacement) {
      const replacement = args.replacements?.[0];
      if (replacement?.find !== expect.replacement.find) { exact = false; notes.push('find is not the requested text'); }
      if (trimOneNewline(replacement?.replacement) !== trimOneNewline(expect.replacement.text)) { exact = false; notes.push('replacement text differs from the requested text'); }
    }
    if (expect.appendText !== undefined && trimEdgeNewlines(args.append) !== trimEdgeNewlines(expect.appendText)) { exact = false; notes.push('append text differs from the requested text'); }
    if (expect.contentText !== undefined && trimOneNewline(args.content) !== trimOneNewline(expect.contentText)) { exact = false; notes.push('content differs from the requested text'); }
    if (expect.shortFindFrom) {
      const find = args.replacements?.[0]?.find ?? '';
      if (find.split('\n').length > expect.shortFindFrom.maxLines || !expect.shortFindFrom.excerpt.includes(find)) { exact = false; notes.push('find is not a short exact copy from the file'); }
    }
  }
  if (expect.contentRequired && !content.trim()) { exact = false; notes.push('no text in the answer'); }
  return { pass: jsonValid && schemaValid && exact, jsonValid, schemaValid, exact, calls: calls.length, notes };
}

/** Sends one case straight to the model server (OpenAI-compatible endpoint, as the proxy does) and judges the answer. */
export async function runCase({ baseUrl, model, tools, testCase, maxTokens = 4000, fetchImpl = fetch }) {
  const started = Date.now();
  let status = 0;
  let body = null;
  try {
    const response = await fetchImpl(`${baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(600_000),
      body: JSON.stringify({ model, stream: false, max_tokens: maxTokens, tools, messages: [{ role: 'system', content: 'You are a software engineering agent. Use the provided tools to act; reply in plain text only when no tool is needed.' }, ...testCase.messages] }) });
    status = response.status;
    body = await response.json().catch(() => null);
  } catch (error) { return { pass: false, httpStatus: 0, jsonValid: false, schemaValid: false, exact: false, calls: 0, notes: [`request failed: ${error?.name ?? 'error'}`], seconds: (Date.now() - started) / 1000 }; }
  const choice = body?.choices?.[0];
  const verdict = evaluateCase({ expect: testCase.expect, tools, status, message: choice?.message });
  return { ...verdict, httpStatus: status, finishReason: choice?.finish_reason ?? null, seconds: Math.round((Date.now() - started) / 100) / 10,
    tokens: { prompt: body?.usage?.prompt_tokens ?? null, completion: body?.usage?.completion_tokens ?? null },
    ...(status !== 200 ? { error: String(body?.error?.message ?? body?.error ?? '').slice(0, 200) } : {}) };
}
