import { isDeepStrictEqual } from 'node:util';

const allowed = new Set(['POST /api/conversations', 'GET /api/conversations/', 'POST /api/conversations/', 'DELETE /api/conversations/']);
const restrictedTools = ['list_repository_tree', 'search_repository', 'read_repository_file', 'apply_repository_patch', 'inspect_git_diff', 'run_profile_validation', 'report_blocker'];
// an earlier run's local coder spent all 36 turns (3 iterations x 12) reading and searching 1,500 lines of App.tsx and the finance API to find the
// real call that lists the user's statements, made six edits, and hit "maximum iterations" before it validated or touched the test.
const openHandsTurnsPerEditValidationIteration = 24;
// Total turns stay under the proxy's 560-message cap (two messages a turn) however many iterations a profile allows. an earlier run's coder was
// cut off at 120 turns while making progress (87 reads, 20 edits, typecheck and the tests passing, the required test not yet written), so
// the ceiling is 240: about an hour at the local model's pace, within the two-hour conversation timer.
const openHandsMaximumTurns = 240;
// How much one read or search may return. 8,000 characters is about a hundred lines of dense TSX, so a 1,500-line file took fifteen reads and a
// model sweeping it in small windows spent most of its turns reading (an earlier run: 87 reads, an earlier run: 135). A model with a very large context can take
// bigger pieces: one read of 300 lines is then one turn, like a read of 30.
export const readOutputCharsByModel = Object.freeze({ 'qwen3.6:35b-ctx256k': 32_000 });

function assertPathBounds(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.some((path) => typeof path !== 'string' || !/^(?!\.git(?:\/|$))(?!\/)(?!.*\\)(?!.*(?:^|\/)\.{1,2}(?:\/|$))[A-Za-z0-9._/@+-]+(?:\/[A-Za-z0-9._@+-]+)*\/?$/.test(path))) throw new Error('openhands_conversation_bounds_invalid');
}

export function assertRestrictedOpenHandsConversation(body) {
  const tools = body?.agent?.tools;
  if (!Array.isArray(tools) || tools.length !== restrictedTools.length || tools.some((tool, index) => tool?.name !== restrictedTools[index])) throw new Error('openhands_conversation_tools_forbidden');
  if (!body?.tool_module_qualnames || Object.keys(body.tool_module_qualnames).length !== restrictedTools.length || restrictedTools.some((name) => body.tool_module_qualnames[name] !== 'acp_restricted_tools')) throw new Error('openhands_conversation_tools_forbidden');
  if (!Array.isArray(body?.agent?.include_default_tools) || body.agent.include_default_tools.length !== 0 || body.plugins !== null || body.hook_config !== null || body.stuck_detection !== false || 'secrets' in body || 'agent_settings' in body || 'agent_profile_id' in body) throw new Error('openhands_conversation_tools_forbidden');
}


/** ConversationInfo omits request-only plugins/module-loading fields. */
export function assertRestrictedOpenHandsConversationState(state, expected) {
  assertRestrictedOpenHandsConversation(expected);
  if (!isDeepStrictEqual(state?.agent?.tools, expected.agent.tools)
    || !isDeepStrictEqual(state?.agent?.include_default_tools, [])
    || Object.keys(state?.agent?.mcp_config ?? {}).length !== 0
    || (state?.client_tools ?? []).length !== 0
    || !isDeepStrictEqual(state?.workspace, expected.workspace)
    || state?.agent?.llm?.model !== expected.agent.llm.model
    || state?.agent?.llm?.base_url !== expected.agent.llm.base_url
    || state?.max_iterations !== expected.max_iterations
    || state?.hook_config !== null || state?.stuck_detection !== false
    || (state?.plugins !== undefined && state.plugins !== null)) {
    throw new Error('openhands_conversation_state_forbidden');
  }
}

export function createRestrictedOpenHandsConversation({ workspacePath, initialMessage, model, proxyUrl, proxySessionToken, allowedReadPaths, allowedWritePaths, validationCommands, maxIterations, llmTimeoutSeconds = null }) {
  if (typeof workspacePath !== 'string' || !/^\/[A-Za-z0-9._/-]+$/.test(workspacePath) || typeof initialMessage !== 'string' || !initialMessage || initialMessage.length > 60000) throw new Error('openhands_conversation_invalid');
  if (typeof model !== 'string' || !/^openai\/[A-Za-z0-9._:-]+$/.test(model) || typeof proxyUrl !== 'string' || !/^http:\/\/[A-Za-z0-9.-]+(?::\d+)?\/?$/.test(proxyUrl) || typeof proxySessionToken !== 'string' || proxySessionToken.length < 16) throw new Error('openhands_conversation_proxy_invalid');
  assertPathBounds(allowedReadPaths); assertPathBounds(allowedWritePaths);
  if (!Array.isArray(validationCommands) || !validationCommands.length || validationCommands.some((command) => !command || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(command.id) || typeof command.executable !== 'string' || !Array.isArray(command.arguments) || command.arguments.some((argument) => typeof argument !== 'string') || !Number.isInteger(command.timeoutSeconds) || command.timeoutSeconds < 1 || command.timeoutSeconds > 1800)) throw new Error('openhands_conversation_validation_invalid');
  if (!Number.isInteger(maxIterations) || maxIterations < 1 || maxIterations > 16) throw new Error('openhands_conversation_iterations_invalid');
  if (llmTimeoutSeconds !== null && (!Number.isInteger(llmTimeoutSeconds) || llmTimeoutSeconds < 60 || llmTimeoutSeconds > 960)) throw new Error('openhands_conversation_llm_timeout_invalid');
  const readOutputChars = readOutputCharsByModel[model.replace(/^openai\//, '')];
  const toolParams = { allowed_read_paths: [...allowedReadPaths], allowed_write_paths: [...allowedWritePaths], validation_commands: structuredClone(validationCommands), ...(readOutputChars ? { read_output_chars: readOutputChars } : {}) };
  const body = {
    workspace: { kind: 'LocalWorkspace', working_dir: workspacePath }, worktree: false,
    initial_message: { role: 'user', content: [{ text: initialMessage }], run: true },
    max_iterations: Math.min(maxIterations * openHandsTurnsPerEditValidationIteration, openHandsMaximumTurns),
    agent: { kind: 'Agent', llm: { model, base_url: proxyUrl, api_key: proxySessionToken, usage_id: 'acp-openhands', is_subscription: false,
      // A local model may need longer than OpenHands' 300 s default; the proxy owns the timeout and a repeat only repeats the wait.
      ...(llmTimeoutSeconds ? { timeout: llmTimeoutSeconds, num_retries: 1 } : {}) }, include_default_tools: [], tools: restrictedTools.map((name) => ({ name, params: toolParams })) },
    tool_module_qualnames: Object.fromEntries(restrictedTools.map((name) => [name, 'acp_restricted_tools'])),
    plugins: null, hook_config: null, autotitle: false, stuck_detection: false,
  };
  assertRestrictedOpenHandsConversation(body);
  return body;
}

function endpoint(baseUrl, path) {
  const url = new URL(path, baseUrl);
  if (url.origin !== new URL(baseUrl).origin || !url.pathname.startsWith('/api/conversations')) throw new Error('openhands_endpoint_forbidden');
  return url;
}

export function createOpenHandsAgentServerClient({ baseUrl, sessionApiKey, fetchImpl = fetch }) {
  if (!/^https?:\/\/[A-Za-z0-9.-]+(?::\d+)?\/?$/.test(baseUrl ?? '')) throw new Error('openhands_server_url_invalid');
  if (typeof sessionApiKey !== 'string' || sessionApiKey.length < 16) throw new Error('openhands_session_key_invalid');
  async function request(method, path, body) {
    const url = endpoint(baseUrl, path);
    const key = `${method} ${path === '/api/conversations' ? path : '/api/conversations/'}`;
    if (!allowed.has(key)) throw new Error('openhands_endpoint_forbidden');
    const response = await fetchImpl(url, { method, headers: { 'x-session-api-key': sessionApiKey, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!response.ok) throw new Error(`openhands_server_${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  return {
    createConversation: (body) => { assertRestrictedOpenHandsConversation(body); return request('POST', '/api/conversations', body); },
    getConversation: (id) => request('GET', `/api/conversations/${encodeURIComponent(id)}`),
    getEvents: (id) => request('GET', `/api/conversations/${encodeURIComponent(id)}/events/search?limit=100`),
    sendEvent: (id, body) => request('POST', `/api/conversations/${encodeURIComponent(id)}/events`, body),
    interrupt: (id) => request('POST', `/api/conversations/${encodeURIComponent(id)}/interrupt`, {}),
    dispose: (id) => request('DELETE', `/api/conversations/${encodeURIComponent(id)}`),
  };
}
