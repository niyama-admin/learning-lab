import { createRestrictedOpenHandsConversation } from './openhands-agent-server-client.mjs';
import { localModels } from './openhands-model-proxy.mjs';
import { validateExecutionRequest, writeBounds } from './execution-runtime.mjs';
import { loadRoleInstructionBundle } from '../workflow/context-packet.mjs';
import { compactPrincipleTierForModel, loadCompactManifest, loadCompactRoleInstructionBundle } from '../workflow/compact-principle-packs.mjs';

function fail(code) { throw new Error(code); }

function selectedValidationCommands(request, commands) {
  if (!Array.isArray(request?.requiredValidationIds) || request.requiredValidationIds.length < 1) fail('openhands_conversation_request_invalid');
  const byId = new Map(commands.map((command) => [command?.id, command]));
  const selected = request.requiredValidationIds.map((id) => byId.get(id));
  if (selected.some((command) => !command)) fail('openhands_conversation_validation_unavailable');
  return selected.map((command) => structuredClone(command));
}

function roleCapabilityPack({ repositoryProfile, role }) {
  const declared = repositoryProfile?.workflow?.implementationContext?.roles?.[role]?.principleCapabilityPacks;
  const allowed = repositoryProfile?.capabilityPacks?.allowed;
  if (!Array.isArray(declared) || declared.length !== 1 || typeof declared[0] !== 'string'
    || !Array.isArray(allowed) || !allowed.includes(declared[0])) fail('openhands_conversation_role_policy_invalid');
  return declared;
}

// Exported so the local-coder eval gives a model exactly the brief the runner gives it (evals/local-coder).
export function initialMessage(request, roleInstructions, priorValidationFeedback = null, acceptanceTest = null) {
  if (!Array.isArray(request?.acceptanceCriteria) || request.acceptanceCriteria.length < 1
    || !Array.isArray(request?.allowedWritePaths) || request.allowedWritePaths.length < 1
    || !Array.isArray(request?.requiredValidationIds) || request.requiredValidationIds.length < 1
    || !Number.isInteger(request?.maxIterations)) fail('openhands_conversation_request_invalid');
  // The story-specific scope comes first, because a long generic policy ahead of it buries what to build; the mandatory
  // policy follows in full and governs how the work is done.
  return [
    'Implement the approved bounded change in the checked-out repository.',
    ...(typeof request.executionBrief === 'string' ? ['', 'Approved implementation brief (what to build, for this story):', request.executionBrief] : []),
    ...(priorValidationFeedback ? ['', priorValidationFeedback.commandId === 'plan-coverage'
      ? 'The previous attempt passed validation but did not do what the plan asks, so it was not delivered. Its edits were discarded; you start from the unchanged repository. Fix these gaps:'
      : `The previous attempt was rejected by independent validation (${priorValidationFeedback.commandId}). Its edits were discarded; you start from the unchanged repository. Avoid these errors:`,
      '```', priorValidationFeedback.output, '```'] : []),
    ...(acceptanceTest ? ['', `ACP wrote the acceptance test ${acceptanceTest.path} before you started. It fails now; your change must make it pass. You cannot edit it. Read it first, and implement:`,
      ...acceptanceTest.functions.map((item) => `- \`${item.signature}\` exported from ${item.module}${item.usedBy?.length ? `, and used by ${item.usedBy.join(', ')}` : ''}`),
      'Your own test file is still required.'] : []),
    '',
    'Acceptance criteria:', ...request.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    '', 'Authorized write paths:', ...request.allowedWritePaths.map((path) => `- ${path}`),
    // an earlier run: a local coder tried three times to create a component file the plan did not list, then used that component
    // from App.tsx anyway and failed the typecheck. When the plan names exact files, say outright that no other file exists
    // to write, and where new code goes instead.
    ...(request.allowedWritePaths.every((path) => !path.endsWith('/'))
      ? ['These are the only files you may write' + (request.supportWritePaths?.length ? ', plus the supporting files below' : '') + '; any other path is refused. Put every new component, hook or helper inside one of them, and import only modules that already exist or are listed here.']
      : []),
    ...(request.supportWritePaths?.length ? ['', 'Supporting files you may also edit, only if a change needs them (they are not required to change). For example, move a helper out of a screen component into one so a test can import it:', ...request.supportWritePaths.map((path) => `- ${path}`)] : []),
    // Files the plan cites as current behavior (for example the web screen mobile must match): read them, never write them.
    ...((() => {
      const references = request.allowedReadPaths.filter((path) => !path.endsWith('/') && !writeBounds(request).includes(path));
      return references.length ? ['', 'Reference files (read with read_repository_file to see how the existing behavior works; never write them):', ...references.map((path) => `- ${path}`)] : [];
    })()),
    '', 'Required validation commands:', ...request.requiredValidationIds.map((id) => `- ${id}`),
    '', `You may perform at most ${request.maxIterations} edit-and-validation iterations.`,
    'Use the authorized write paths as your work plan: first read each one with read_repository_file (they are readable under the authorized read paths), then apply the smallest exact replacement, inspect_git_diff, and run every required validation command.',
    // an earlier run: qwen3.6:35b read a 1,539-line App.tsx 68 times in 120 turns, paging through all of it again after every edit.
    'Every tool call is one turn whatever its size, so read in big pieces: one read of 300 or 400 lines (start_line and end_line, at most 400 lines) costs the same turn as a read of 30, and many small windows of the same file waste your turns. When a read stops early it says where to continue (nextStartLine). For a file longer than 400 lines the first read carries an outline (L<line>: declaration): use it to jump to the region you need, or find a line with search_repository. Never page through a whole long file, and do not read a range you already have: earlier reads stay in the conversation, and your own edits tell you what the text is now.',
    'To read one function, component, class or type, send its name as symbol to read_repository_file (no line range). search_repository can show lines around each hit with context_lines and says which function each hit is in, so one search often replaces a search and several reads.',
    // an earlier run: the coder copied a 1,600-character block as one find, ran into its output limit mid-call, and OpenHands took the
    // unfinished text for a final answer. It also wrote mock data and "for now" stubs twice (an earlier run, an earlier run).
    'To add a new test case, or any text, at the END of an existing file, send append (the text to add) instead of replacements: it needs no find text and cannot miss.',
    'Keep every find to the fewest lines that occur exactly once in the file, usually one to three lines and never a whole block or function; change a long region with several small replacements.',
    // an earlier run and an earlier run: the coder put its helpers in App.tsx, which a unit test cannot import, so it pasted copies of them into the test file and then
    // asserted values that its own copies did not produce.
    'A test must import and exercise the real exported code. Never paste a copy of a function into a test file (a test of a copy proves nothing). Put pure logic in a plain module a test can import, such as the helper file the plan names, export it, and test that export; a component file that pulls in the UI framework cannot be imported by a unit test.',
    'Write real, working code: no mock, placeholder or demonstration data, no hardcoded sample values and no "for now" stubs. Read the reference files and reuse the repository\'s own code and API calls.',
    'For an existing file, apply_repository_patch requires path and replacements containing one or more objects with exact find and replacement strings copied from the read content. For a new authorized file, send path and its complete content. Never send a unified diff, a patch field, an empty replacements list, or both modes.',
    'Do not list_repository_tree or search_repository before reading those named files unless a named path is absent (inside a file longer than 400 lines, searching for a name is how you find its line). Do not report a blocker until you have attempted that bounded plan and have tool evidence for it.',
    'Use only the supplied ACP tools. Do not attempt shell, GitHub, network, credential, plugin, hook, or workspace configuration access.',
    'A refused tool call names the rule it broke: change the call to satisfy that rule, never resend the same call. Use only the required validation command ids listed above.',
    'Inspect the diff and run every required validation command before reporting completion or a bounded blocker.',
    'Validation counts only when it runs after your last edit: every edit makes earlier results stale, so finish with a validation run that follows your final change.',
    'Write blank lines as completely empty lines and never leave trailing spaces or tabs: diff-based validation such as git diff --check rejects trailing whitespace.',
    '', 'The policy below governs how you work; the brief above defines what you build.',
    `Mandatory role policy bundle (${request.role}):`, roleInstructions,
  ].join('\n');
}

/**
 * Binds an already-reviewed ACP ExecutionRequest to the only conversation
 * payload accepted by the restricted agent-server. Runtime provisioning owns
 * the workspace and proxy token; neither can be chosen by an agent request.
 */
export function createOpenHandsConversationFactory({ workspacePath, model, proxyUrl, proxySessionToken, validationCommands, repositoryProfile, contextPolicy } = {}) {
  if (!Array.isArray(validationCommands) || validationCommands.length < 1) fail('openhands_conversation_validation_configuration_invalid');
  if (!repositoryProfile || typeof repositoryProfile.id !== 'string' || !contextPolicy || typeof contextPolicy !== 'object') fail('openhands_conversation_role_policy_configuration_invalid');
  const knownValidationIds = new Set(validationCommands.map((command) => command?.id));
  if (knownValidationIds.size !== validationCommands.length || knownValidationIds.has(undefined)) fail('openhands_conversation_validation_configuration_invalid');
  return async (candidate, { priorValidationFeedback = null, acceptanceTest = null } = {}) => {
    const request = validateExecutionRequest(candidate, { knownValidationIds });
    if (model !== `openai/${request.modelRoute.id}`) fail('openhands_conversation_model_route_mismatch');
    if (request.repositoryId !== repositoryProfile.id) fail('openhands_conversation_repository_mismatch');
    const repositoryCapabilities = roleCapabilityPack({ repositoryProfile, role: request.role });
    const manifest = await loadCompactManifest();
    const tier = compactPrincipleTierForModel(manifest, request.modelRoute.id);
    // Local model routes use the checked-in compact bundle for their tier and
    // never fall back to the full bundle, which would overflow their window.
    const roleInstructions = tier
      ? await loadCompactRoleInstructionBundle({ manifest, policy: contextPolicy, role: request.role, capability: repositoryCapabilities[0], tier })
      : await loadRoleInstructionBundle({ policy: contextPolicy, role: request.role, repositoryCapabilities, includeProvenance: true });
    return createRestrictedOpenHandsConversation({
    workspacePath,
    initialMessage: initialMessage(request, roleInstructions, priorValidationFeedback, acceptanceTest),
    model,
    proxyUrl,
    proxySessionToken,
    allowedReadPaths: request.allowedReadPaths,
    allowedWritePaths: writeBounds(request),
    validationCommands: selectedValidationCommands(request, validationCommands),
    maxIterations: request.maxIterations,
    // Above the proxy's 600 s local timeout, so the proxy's named timeout is what the run reports.
    llmTimeoutSeconds: localModels.has(request.modelRoute.id) ? 660 : null,
    });
  };
}
