import { createHash } from 'node:crypto';

const schemaVersion = 1;
const terminalStatuses = new Set([
  'validated',
  'blocked',
  'cancelled',
  'timed_out',
  'validation_exhausted',
  'policy_rejected',
  'runtime_failed',
]);

function fail(code) {
  throw new Error(code);
}

function assert(condition, code) {
  if (!condition) fail(code);
}

function clone(value) {
  return structuredClone(value);
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function isSha(value) {
  return typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value);
}

function isDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
}

function normalizePath(value, code = 'execution_path_invalid', { allowTrailingSlash = false } = {}) {
  assert(typeof value === 'string' && value.length > 0 && value.length <= 512, code);
  assert(!value.includes('\\') && !value.startsWith('/') && !value.includes('\0'), code);
  const hasTrailingSlash = value.endsWith('/');
  assert(!hasTrailingSlash || allowTrailingSlash, code);
  const segments = (hasTrailingSlash ? value.slice(0, -1) : value).split('/');
  assert(segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..'), code);
  assert(segments[0] !== '.git', code);
  return value;
}

function normalizePathBounds(paths, field) {
  assert(Array.isArray(paths) && paths.length > 0 && paths.length <= 64, 'execution_path_bounds_invalid');
  const normalized = paths.map((path) => normalizePath(path, 'execution_path_invalid', { allowTrailingSlash: true }));
  assert(new Set(normalized).size === normalized.length, 'execution_path_bounds_invalid');
  return normalized.sort();
}

/** Everything a candidate may change: the plan's files plus the support files that sit beside its tests. */
export const writeBounds = (request) => [...request.allowedWritePaths, ...(request.supportWritePaths ?? [])];

function isWithinBounds(path, bounds) {
  const normalized = normalizePath(path, 'execution_changed_path_forbidden');
  return bounds.some((bound) => normalized === bound || (bound.endsWith('/') && normalized.startsWith(bound)));
}

function requestPayload(request) {
  const { requestDigest, ...payload } = request;
  return payload;
}

export function validateExecutionRequest(candidate, { knownValidationIds } = {}) {
  assert(candidate && typeof candidate === 'object' && !Array.isArray(candidate), 'execution_request_invalid');
  assert(candidate.schemaVersion === schemaVersion, 'execution_schema_unsupported');
  assert(typeof candidate.runId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(candidate.runId), 'execution_run_id_invalid');
  assert(typeof candidate.repositoryId === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(candidate.repositoryId), 'execution_repository_invalid');
  assert(isSha(candidate.baseSha), 'execution_base_sha_invalid');
  assert(typeof candidate.role === 'string' && /^[a-z_]{2,80}$/.test(candidate.role), 'execution_role_invalid');
  assert(candidate.subjectRef && typeof candidate.subjectRef === 'object' && !Array.isArray(candidate.subjectRef), 'execution_subject_invalid');
  assert(isDigest(candidate.profileRevision), 'execution_profile_revision_invalid');
  const allowedReadPaths = normalizePathBounds(candidate.allowedReadPaths, 'allowedReadPaths');
  const allowedWritePaths = normalizePathBounds(candidate.allowedWritePaths, 'allowedWritePaths');
  if (candidate.supportWritePaths !== undefined) {
    const support = normalizePathBounds(candidate.supportWritePaths, 'supportWritePaths');
    assert(support.length <= 16 && support.every((path) => !path.endsWith('/') && !allowedWritePaths.includes(path)), 'execution_support_paths_invalid');
  }
  assert(Array.isArray(candidate.requiredValidationIds) && candidate.requiredValidationIds.length > 0 && candidate.requiredValidationIds.length <= 32, 'execution_validation_ids_invalid');
  assert(candidate.requiredValidationIds.every((id) => typeof id === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)), 'execution_validation_ids_invalid');
  assert(new Set(candidate.requiredValidationIds).size === candidate.requiredValidationIds.length, 'execution_validation_ids_invalid');
  if (knownValidationIds) assert(candidate.requiredValidationIds.every((id) => knownValidationIds.has(id)), 'execution_validation_command_unknown');
  assert(Array.isArray(candidate.acceptanceCriteria) && candidate.acceptanceCriteria.length > 0 && candidate.acceptanceCriteria.length <= 32, 'execution_acceptance_criteria_invalid');
  assert(candidate.acceptanceCriteria.every((criterion) => typeof criterion === 'string' && criterion.length > 0 && criterion.length <= 4000), 'execution_acceptance_criteria_invalid');
  if (candidate.executionBrief !== undefined) {
    assert(typeof candidate.executionBrief === 'string' && candidate.executionBrief.length > 0 && candidate.executionBrief.length <= 12_000, 'execution_brief_invalid');
  }
  // A rework request starts from a prior candidate applied as uncommitted work;
  // the patch travels separately and must hash to this digest.
  if (candidate.startingPatchDigest !== undefined) assert(isDigest(candidate.startingPatchDigest), 'execution_starting_patch_digest_invalid');
  assert(Array.isArray(candidate.contextRefs) && candidate.contextRefs.length <= 32 && candidate.contextRefs.every((ref) => typeof ref === 'string' && ref.length > 0 && ref.length <= 256), 'execution_context_refs_invalid');
  assert(Number.isInteger(candidate.maxIterations) && candidate.maxIterations >= 1 && candidate.maxIterations <= 16, 'execution_iterations_invalid');
  assert(typeof candidate.deadlineAt === 'string' && Number.isFinite(Date.parse(candidate.deadlineAt)), 'execution_deadline_invalid');
  assert(candidate.modelRoute && typeof candidate.modelRoute.id === 'string' && candidate.modelRoute.id.length > 0 && Number.isInteger(candidate.modelRoute.tokenCeiling) && candidate.modelRoute.tokenCeiling > 0, 'execution_model_route_invalid');
  assert(isDigest(candidate.requestDigest), 'execution_request_digest_invalid');
  assert(sha256(requestPayload(candidate)) === candidate.requestDigest, 'execution_request_digest_mismatch');
  return {
    ...clone(candidate),
    allowedReadPaths,
    allowedWritePaths,
    ...(candidate.supportWritePaths !== undefined ? { supportWritePaths: normalizePathBounds(candidate.supportWritePaths, 'supportWritePaths') } : {}),
    requiredValidationIds: [...candidate.requiredValidationIds].sort(),
  };
}

export function createExecutionRequest(input) {
  const request = { schemaVersion, ...clone(input) };
  delete request.requestDigest;
  return { ...request, requestDigest: sha256(request) };
}

export function validateTerminalResult(request, candidate) {
  assert(candidate && typeof candidate === 'object' && !Array.isArray(candidate), 'execution_result_invalid');
  assert(terminalStatuses.has(candidate.status), 'execution_result_status_invalid');
  assert(candidate.status !== 'cancelled', 'execution_result_cancel_requires_cancel');
  assert(candidate.baseSha === request.baseSha, 'execution_result_base_sha_mismatch');
  assert(candidate.profileRevision === request.profileRevision, 'execution_result_profile_revision_mismatch');
  assert(Number.isInteger(candidate.iterationCount) && candidate.iterationCount >= 0 && candidate.iterationCount <= request.maxIterations, 'execution_result_iteration_invalid');
  if (candidate.status !== 'validated') return { ...clone(candidate), requestDigest: request.requestDigest };

  if (candidate.reviewFindings !== undefined) {
    assert(Array.isArray(candidate.reviewFindings) && candidate.reviewFindings.length <= 8
      && candidate.reviewFindings.every((finding) => typeof finding === 'string' && finding.length <= 2000), 'execution_review_findings_invalid');
  }
  assert(isSha(candidate.commitSha), 'execution_commit_sha_invalid');
  assert(isDigest(candidate.diffDigest), 'execution_diff_digest_invalid');
  assert(Array.isArray(candidate.changedPaths) && candidate.changedPaths.length > 0, 'execution_changed_paths_invalid');
  assert(candidate.changedPaths.every((path) => isWithinBounds(path, writeBounds(request))), 'execution_changed_path_forbidden');
  assert(Array.isArray(candidate.validationResults), 'execution_validation_evidence_invalid');
  const results = new Map();
  for (const result of candidate.validationResults) {
    assert(result && typeof result === 'object' && request.requiredValidationIds.includes(result.commandId), 'execution_validation_command_unknown');
    assert(result.status === 'passed', 'execution_validation_not_passed');
    assert(result.testedSha === candidate.commitSha, 'execution_validation_sha_mismatch');
    assert(isDigest(result.commandSpecDigest), 'execution_validation_digest_invalid');
    assert(!results.has(result.commandId), 'execution_validation_evidence_duplicate');
    results.set(result.commandId, clone(result));
  }
  assert(results.size === request.requiredValidationIds.length, 'execution_validation_evidence_incomplete');
  return {
    ...clone(candidate), requestDigest: request.requestDigest,
    changedPaths: [...candidate.changedPaths].sort(),
    validationResults: [...results.values()].sort((left, right) => left.commandId.localeCompare(right.commandId)),
  };
}

export function evaluateExecutionResultForDelivery({ request, result, currentHeadSha, leaseActive, killSwitchActive }) {
  if (killSwitchActive) return { permitted: false, reason: 'execution_kill_switch_active' };
  if (!leaseActive) return { permitted: false, reason: 'execution_lease_lost' };
  if (!result || result.status !== 'validated') return { permitted: false, reason: 'execution_not_validated' };
  if (result.requestDigest !== request.requestDigest) return { permitted: false, reason: 'execution_request_digest_mismatch' };
  if (result.profileRevision !== request.profileRevision) return { permitted: false, reason: 'execution_profile_revision_mismatch' };
  if (result.commitSha !== currentHeadSha) return { permitted: false, reason: 'execution_head_sha_mismatch' };
  if (!Array.isArray(result.validationResults) || result.validationResults.length !== request.requiredValidationIds.length
    || result.validationResults.some((item) => item.status !== 'passed' || item.testedSha !== result.commitSha)
    || !request.requiredValidationIds.every((id) => result.validationResults.some((item) => item.commandId === id))) {
    return { permitted: false, reason: 'execution_validation_evidence_incomplete' };
  }
  return { permitted: true, commitSha: result.commitSha };
}

export class FakeExecutionRuntime {
  #runs = new Map();

  constructor({ knownValidationIds = [] } = {}) {
    this.knownValidationIds = new Set(knownValidationIds);
  }

  async startRun(candidate) {
    const request = validateExecutionRequest(candidate, { knownValidationIds: this.knownValidationIds });
    const existing = this.#runs.get(request.runId);
    if (existing) {
      if (existing.request.requestDigest !== request.requestDigest) fail('execution_request_conflict');
      return clone(existing.handle);
    }
    const handle = { runId: request.runId, requestDigest: request.requestDigest, status: 'queued' };
    this.#runs.set(request.runId, { request, handle, snapshot: { ...handle, repositoryId: request.repositoryId, baseSha: request.baseSha } });
    return clone(handle);
  }

  async getRun(runId) {
    const run = this.#runs.get(runId);
    if (!run) fail('execution_run_not_found');
    return clone(run.snapshot);
  }

  async cancelRun(runId, reason) {
    const run = this.#runs.get(runId);
    if (!run) fail('execution_run_not_found');
    if (terminalStatuses.has(run.snapshot.status)) return { runId, status: run.snapshot.status, alreadyTerminal: true };
    assert(typeof reason === 'string' && reason.length > 0, 'execution_cancellation_reason_invalid');
    run.snapshot = { ...run.snapshot, status: 'cancelled', terminalReason: reason, requestDigest: run.request.requestDigest };
    return { runId, status: 'cancelled', alreadyTerminal: false };
  }

  async completeRun(runId, candidate) {
    const run = this.#runs.get(runId);
    if (!run) fail('execution_run_not_found');
    if (terminalStatuses.has(run.snapshot.status)) fail('execution_result_terminal');
    const result = validateTerminalResult(run.request, candidate);
    run.snapshot = { ...run.snapshot, ...result };
    return clone(run.snapshot);
  }

  async disposeRun(runId) {
    const run = this.#runs.get(runId);
    if (!run) fail('execution_run_not_found');
    if (!terminalStatuses.has(run.snapshot.status)) fail('execution_disposal_not_terminal');
    if (run.snapshot.disposedAt) return { runId, disposed: true, alreadyDisposed: true };
    run.snapshot = { ...run.snapshot, disposedAt: new Date().toISOString() };
    return { runId, disposed: true, alreadyDisposed: false };
  }
}
