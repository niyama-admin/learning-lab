const engineeringRoles = new Set(['backend_engineer', 'frontend_engineer', 'devops_engineer']);
const applicationEngineeringRoles = new Set(['backend_engineer', 'frontend_engineer']);
const maximumManifestFiles = 8;
// A hosted Engineer's output schema still caps each file at 80 KB; this bound admits a local candidate's edit to a larger
// existing file (ACP-333) while the whole manifest stays within 256 KB.
const maximumFileBytes = 256 * 1024;
const maximumManifestBytes = 256 * 1024;
const maximumEditRegionBytes = 12 * 1024;

const alwaysProtectedPathPatterns = [
  /^\.git(?:\/|$)/i,
  /^(?:AGENTS\.md|CODEOWNERS|CODEOWNERS\.md)$/i,
  /^(?:agents|merge-gates|repositories\/profiles|principle-packs|reference-context)(?:\/|$)/i,
  /(?:^|\/)(?:\.env(?:\.|$)|secrets?\.(?:json|ya?ml|txt)$|credentials?(?:\/|\.|$))/i,
];

const applicationProtectedPathPatterns = [
  /^\.github(?:\/|$)/i,
  /^(?:infra|infrastructure|terraform|helm|kubernetes|deploy|deployment)(?:\/|$)/i,
  /(?:^|\/)(?:Dockerfile|docker-compose(?:\.[^/]+)?\.ya?ml)$/i,
];

const unsafeWorkflowPatterns = [
  /(?:^|\s)pull_request_target\s*:/im,
  /(?:^|\s)workflow_run\s*:/im,
  /(?:^|\s)repository_dispatch\s*:/im,
  /permissions\s*:\s*write-all\b/im,
  /secrets\s*:\s*inherit\b/im,
];

function parseJsonObject(output, label, { allowExactJsonFence = false } = {}) {
  let value;
  try {
    const trimmed = output.trim();
    const fenced = allowExactJsonFence ? trimmed.match(/^```json[ \t]*\r?\n([\s\S]*?)\r?\n```$/i) : null;
    value = JSON.parse(fenced ? fenced[1].trim() : trimmed);
  } catch { throw new Error(`${label}_json_invalid`); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}_json_invalid`);
  return value;
}

function exactKeys(value, keys, label) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label}_fields_invalid`);
  }
}

function exactKeysWithOptionalOccurrence(value, keys, label) {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  const expectedWithOccurrence = [...keys, 'occurrence'].sort();
  const matches = (candidate) => actual.length === candidate.length
    && actual.every((key, index) => key === candidate[index]);
  if (!matches(expected) && !matches(expectedWithOccurrence)) {
    throw new Error(`${label}_fields_invalid`);
  }
}

function optionalAnchorOccurrence(value, label) {
  if (value === undefined) return null;
  if (!Number.isInteger(value) || value < 1 || value > 128) throw new Error(`${label}_invalid`);
  return value;
}

function locateExactAnchor({ source, find, occurrence }) {
  const locations = [];
  for (let start = source.indexOf(find); start >= 0; start = source.indexOf(find, start + 1)) {
    locations.push(start);
  }
  if (locations.length === 0 || (locations.length > 1 && occurrence === null)) {
    throw new Error('engineering_manifest_edit_anchor_invalid');
  }
  const index = (occurrence ?? 1) - 1;
  if (index >= locations.length) throw new Error('engineering_manifest_edit_anchor_invalid');
  return locations[index];
}

function safePath(value, label) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 240 || value.includes('\\')
    || value.startsWith('/') || value.endsWith('/') || value.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error(`${label}_path_invalid`);
  }
  return value;
}

function boundedText(value, label, minimum, maximum) {
  if (typeof value !== 'string' || value.trim().length < minimum || Buffer.byteLength(value, 'utf8') > maximum) {
    throw new Error(`${label}_invalid`);
  }
  return value.trim();
}

function boundedStringArray(value, label, maximumItems, maximumBytes) {
  if (!Array.isArray(value) || value.length > maximumItems) throw new Error(`${label}_invalid`);
  return value.map((item) => boundedText(item, label, 1, maximumBytes));
}

export const testEvidencePathPattern = '(?:^|/)(?:test|tests|eval|evals)(?:/|$)|\\.(?:test|spec|eval)\\.[^/]+$|_test\\.go$';
const testEvidencePathRegex = new RegExp(testEvidencePathPattern, 'i');

export function testEvidencePath(path) {
  return typeof path === 'string' && testEvidencePathRegex.test(path);
}

function validateApplicationEngineeringImplementationReworkValue(implementation) {
  exactKeys(implementation, ['summary', 'implementationEdits', 'risks'], 'engineering_rework_implementation');
  boundedText(implementation.summary, 'engineering_rework_implementation_summary', 10, 1000);
  if (!Array.isArray(implementation.implementationEdits)
    || implementation.implementationEdits.length < 1 || implementation.implementationEdits.length > 6) {
    throw new Error('engineering_rework_implementation_edits_invalid');
  }
  const retainedPaths = new Set();
  let totalRegions = 0;
  for (const file of implementation.implementationEdits) {
    if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error('engineering_rework_implementation_edit_invalid');
    exactKeys(file, ['path', 'regions'], 'engineering_rework_implementation_edit');
    const path = safePath(file.path, 'engineering_rework_implementation_edit');
    if (retainedPaths.has(path)) throw new Error('engineering_rework_implementation_path_duplicate');
    retainedPaths.add(path);
    if (testEvidencePath(path)) throw new Error('engineering_rework_implementation_test_path_forbidden');
    if (!Array.isArray(file.regions) || file.regions.length < 1 || file.regions.length > 6) {
      throw new Error('engineering_rework_implementation_regions_invalid');
    }
    totalRegions += file.regions.length;
    if (totalRegions > 12) throw new Error('engineering_rework_implementation_regions_invalid');
    const retainedFinds = new Set();
    for (const region of file.regions) {
      if (!region || typeof region !== 'object' || Array.isArray(region)) throw new Error('engineering_rework_implementation_region_invalid');
      exactKeysWithOptionalOccurrence(region, ['find', 'replacement'], 'engineering_rework_implementation_region');
      optionalAnchorOccurrence(region.occurrence, 'engineering_rework_implementation_region_occurrence');
      if (typeof region.find !== 'string' || typeof region.replacement !== 'string'
        || region.find.includes('\0') || region.replacement.includes('\0')
        || Buffer.byteLength(region.find, 'utf8') > maximumEditRegionBytes
        || Buffer.byteLength(region.replacement, 'utf8') > maximumEditRegionBytes) {
        throw new Error('engineering_rework_implementation_region_invalid');
      }
      if (retainedFinds.has(region.find)) throw new Error('engineering_rework_implementation_region_duplicate');
      retainedFinds.add(region.find);
    }
  }
  boundedStringArray(implementation.risks, 'engineering_rework_implementation_risk', 8, 500);
  return implementation;
}

export function parseApplicationEngineeringImplementationReworkOutput(output) {
  return validateApplicationEngineeringImplementationReworkValue(parseJsonObject(output, 'engineering_rework_implementation'));
}

function validateApplicationEngineeringTestReworkValue(tests) {
  exactKeys(tests, ['testEdits', 'validationCommandIds'], 'engineering_rework_test');
  if (!Array.isArray(tests.testEdits) || tests.testEdits.length !== 1) {
    throw new Error('engineering_rework_test_edits_invalid');
  }
  if (tests.testEdits.some(({ path }) => typeof path !== 'string' || !testEvidencePath(path))) {
    throw new Error('engineering_rework_test_path_forbidden');
  }
  boundedStringArray(tests.validationCommandIds, 'engineering_rework_validation', 20, 100);
  return tests;
}

function parseApplicationEngineeringTestReworkOutput(output) {
  return validateApplicationEngineeringTestReworkValue(parseJsonObject(output, 'engineering_rework_test'));
}

export function combineApplicationEngineeringReworkOutputs({ implementationOutput, testOutput }) {
  const implementation = parseApplicationEngineeringImplementationReworkOutput(implementationOutput);
  const tests = parseApplicationEngineeringTestReworkOutput(testOutput);
  return JSON.stringify({
    summary: implementation.summary,
    implementationEdits: implementation.implementationEdits,
    testEdits: tests.testEdits,
    validationCommandIds: tests.validationCommandIds,
    risks: implementation.risks,
  });
}

function normalizeFlatExactRegionEdits({ edits, sourceByPath, existingPaths, retainedPaths = new Set() }) {
  return edits.map((edit) => {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) throw new Error('engineering_manifest_edit_invalid');
    exactKeysWithOptionalOccurrence(edit, ['path', 'find', 'replacement'], 'engineering_manifest_edit');
    const path = safePath(edit.path, 'engineering_manifest_edit');
    if (retainedPaths.has(path)) throw new Error('engineering_manifest_edit_path_duplicate');
    retainedPaths.add(path);
    if (typeof edit.find !== 'string' || typeof edit.replacement !== 'string'
      || edit.find.includes('\0') || edit.replacement.includes('\0')
      || Buffer.byteLength(edit.find, 'utf8') > maximumEditRegionBytes
      || Buffer.byteLength(edit.replacement, 'utf8') > maximumEditRegionBytes) {
      throw new Error('engineering_manifest_edit_content_invalid');
    }
    const occurrence = optionalAnchorOccurrence(edit.occurrence, 'engineering_manifest_edit_occurrence');
    if (!existingPaths.has(path)) {
      if (edit.find !== '' || edit.replacement.length < 1 || occurrence !== null) throw new Error('engineering_manifest_edit_create_invalid');
      return { path, content: edit.replacement };
    }
    const source = sourceByPath.get(path);
    if (typeof source !== 'string') throw new Error('engineering_manifest_edit_source_unavailable');
    if (edit.find.length === 0) throw new Error('engineering_manifest_edit_anchor_invalid');
    const first = locateExactAnchor({ source, find: edit.find, occurrence });
    return { path, content: `${source.slice(0, first)}${edit.replacement}${source.slice(first + edit.find.length)}` };
  });
}

function normalizeGroupedImplementationReworkEdits({ implementation, sourceByPath, existingPaths }) {
  return implementation.implementationEdits.map(({ path, regions }) => {
    if (!existingPaths.has(path)) {
      if (regions.length !== 1 || regions[0].find !== '' || regions[0].replacement.length < 1) {
        throw new Error('engineering_manifest_edit_create_invalid');
      }
      return { path, content: regions[0].replacement };
    }
    const source = sourceByPath.get(path);
    if (typeof source !== 'string') throw new Error('engineering_manifest_edit_source_unavailable');
    const located = regions.map(({ find, replacement, occurrence }) => {
      if (find.length === 0) throw new Error('engineering_manifest_edit_anchor_invalid');
      const start = locateExactAnchor({ source, find, occurrence: optionalAnchorOccurrence(occurrence, 'engineering_rework_implementation_region_occurrence') });
      return { start, end: start + find.length, replacement };
    }).sort((left, right) => left.start - right.start);
    if (located.some((region, index) => index > 0 && located[index - 1].end > region.start)) {
      throw new Error('engineering_manifest_edit_regions_overlap');
    }
    let content = source;
    for (const region of [...located].reverse()) {
      content = `${content.slice(0, region.start)}${region.replacement}${content.slice(region.end)}`;
    }
    return { path, content };
  });
}

export function validateApplicationEngineeringImplementationReworkAgainstBase({ output, sourceFiles = [], repositoryPaths = [] }) {
  const implementation = parseApplicationEngineeringImplementationReworkOutput(output);
  normalizeGroupedImplementationReworkEdits({
    implementation,
    sourceByPath: new Map(sourceFiles.map((file) => [file?.path, file?.content])),
    existingPaths: new Set(repositoryPaths),
  });
  const sourcePaths = new Set(sourceFiles.map((file) => file?.path));
  const existingPaths = new Set(repositoryPaths);
  if (!implementation.implementationEdits.some(({ path }) => existingPaths.has(path) && sourcePaths.has(path))) {
    throw new Error('engineering_manifest_existing_integration_required');
  }
  return implementation;
}

export function validateApplicationEngineeringTestReworkAgainstBase({ output, sourceFiles = [], repositoryPaths = [], retainedPaths = [] }) {
  const tests = parseApplicationEngineeringTestReworkOutput(output);
  normalizeFlatExactRegionEdits({
    edits: tests.testEdits,
    sourceByPath: new Map(sourceFiles.map((file) => [file?.path, file?.content])),
    existingPaths: new Set(repositoryPaths),
    retainedPaths: new Set(retainedPaths),
  });
  return tests;
}

export function normalizeApplicationEngineeringReworkManifestOutput({
  output, role, sourceFiles = [], repositoryPaths = [], wholeFileTestRepair = false,
}) {
  if (!applicationEngineeringRoles.has(role)) throw new Error('engineering_manifest_application_role_invalid');
  const value = parseJsonObject(output, 'engineering_manifest');
  exactKeys(value, ['summary', 'implementationEdits', 'testEdits', 'validationCommandIds', 'risks'], 'engineering_manifest');
  const implementation = validateApplicationEngineeringImplementationReworkValue({
    summary: value.summary,
    implementationEdits: value.implementationEdits,
    risks: value.risks,
  });
  const tests = validateApplicationEngineeringTestReworkValue({
    testEdits: value.testEdits,
    validationCommandIds: value.validationCommandIds,
  });
  const sourceByPath = new Map(sourceFiles.map((file) => [file?.path, file?.content]));
  const existingPaths = new Set(repositoryPaths);
  const changes = normalizeGroupedImplementationReworkEdits({ implementation, sourceByPath, existingPaths });
  if (!implementation.implementationEdits.some(({ path }) => existingPaths.has(path) && sourceByPath.has(path))) {
    throw new Error('engineering_manifest_existing_integration_required');
  }
  const wholeFileTest = tests.testEdits.find((edit) => edit?.wholeFile === true);
  const testChanges = wholeFileTest
    ? (() => {
        if (!wholeFileTestRepair || tests.testEdits.length !== 1 || !wholeFileTest || typeof wholeFileTest.path !== 'string'
          || typeof wholeFileTest.replacement !== 'string' || Object.keys(wholeFileTest).length !== 3
          || !existingPaths.has(wholeFileTest.path) || !sourceByPath.has(wholeFileTest.path)
          || Buffer.byteLength(wholeFileTest.replacement, 'utf8') > maximumEditRegionBytes
          || changes.some(({ path }) => path === wholeFileTest.path)) {
          throw new Error('engineering_manifest_whole_file_test_repair_invalid');
        }
        return [{ path: wholeFileTest.path, content: wholeFileTest.replacement }];
      })()
    : normalizeFlatExactRegionEdits({
        edits: tests.testEdits,
        sourceByPath,
        existingPaths,
        retainedPaths: new Set(changes.map(({ path }) => path)),
      });
  return JSON.stringify({
    summary: implementation.summary,
    changes: [...changes, ...testChanges],
    validationCommandIds: tests.validationCommandIds,
    risks: implementation.risks,
  });
}

export function normalizeApplicationEngineeringManifestOutput({ output, role, sourceFiles = [], repositoryPaths = [] }) {
  if (!applicationEngineeringRoles.has(role)) throw new Error('engineering_manifest_application_role_invalid');
  const value = parseJsonObject(output, 'engineering_manifest');
  exactKeys(value, ['summary', 'implementationEdits', 'testEdits', 'validationCommandIds', 'risks'], 'engineering_manifest');
  if (!Array.isArray(value.implementationEdits) || value.implementationEdits.length < 1 || value.implementationEdits.length > 4) {
    throw new Error('engineering_manifest_implementation_edits_invalid');
  }
  if (!Array.isArray(value.testEdits) || value.testEdits.length < 1 || value.testEdits.length > 4) {
    throw new Error('engineering_manifest_test_edits_invalid');
  }
  if (value.implementationEdits.some((edit) => testEvidencePath(edit?.path))) {
    throw new Error('engineering_manifest_implementation_edits_invalid');
  }
  if (value.testEdits.some((edit) => !testEvidencePath(edit?.path))) {
    throw new Error('engineering_manifest_test_edits_invalid');
  }
  const sourceByPath = new Map(sourceFiles.map((file) => [file?.path, file?.content]));
  const existingPaths = new Set(repositoryPaths);
  const changes = normalizeFlatExactRegionEdits({
    edits: [...value.implementationEdits, ...value.testEdits],
    sourceByPath,
    existingPaths,
  });
  const implementationPaths = value.implementationEdits.map((edit) => safePath(edit?.path, 'engineering_manifest_edit'));
  if (!implementationPaths.some((path) => existingPaths.has(path) && sourceByPath.has(path))) {
    throw new Error('engineering_manifest_existing_integration_required');
  }
  return JSON.stringify({
    summary: value.summary,
    changes,
    validationCommandIds: value.validationCommandIds,
    risks: value.risks,
  });
}

function validateDevopsPathPolicy(policy) {
  const arrays = ['allowedPathPrefixes', 'allowedRootFiles', 'testPathPrefixes'];
  if (!policy || arrays.some((field) => !Array.isArray(policy[field]) || policy[field].length < 1
    || policy[field].some((value) => typeof value !== 'string' || !value || value.includes('\\') || value.includes('..')))) {
    throw new Error('engineering_manifest_devops_policy_invalid');
  }
  return policy;
}

function matchesPrefix(path, prefixes) { return prefixes.some((prefix) => path.startsWith(prefix)); }

function validateWorkflowContent(path, content) {
  if (!path.startsWith('.github/workflows/')) return;
  if (!/^\s*permissions\s*:/im.test(content) || unsafeWorkflowPatterns.some((pattern) => pattern.test(content))) {
    throw new Error('engineering_manifest_workflow_unsafe');
  }
  for (const line of content.split(/\r?\n/)) {
    const uses = line.match(/^\s*(?:-\s*)?uses\s*:\s*([^\s#]+)\s*(?:#.*)?$/i)?.[1];
    if (!uses || uses.startsWith('./')) continue;
    const separator = uses.lastIndexOf('@');
    if (separator < 1 || !/^[0-9a-f]{40}$/i.test(uses.slice(separator + 1))) {
      throw new Error('engineering_manifest_workflow_unsafe');
    }
  }
}

export function parseRepositoryScout({ output, availablePaths, maximumFiles = 12 }) {
  if (!Number.isInteger(maximumFiles) || maximumFiles < 1 || maximumFiles > 24) throw new Error('engineering_scout_limit_invalid');
  if (!Array.isArray(availablePaths) || availablePaths.some((path) => typeof path !== 'string')) throw new Error('engineering_scout_tree_invalid');
  const value = parseJsonObject(output, 'engineering_scout');
  exactKeys(value, ['filesToRead'], 'engineering_scout');
  if (!Array.isArray(value.filesToRead) || value.filesToRead.length < 1 || value.filesToRead.length > maximumFiles) {
    throw new Error('engineering_scout_files_invalid');
  }
  const available = new Set(availablePaths);
  const paths = [];
  const retained = new Set();
  for (const candidate of value.filesToRead.map((path) => safePath(path, 'engineering_scout'))) {
    if (!available.has(candidate) || retained.has(candidate)) continue;
    retained.add(candidate);
    paths.push(candidate);
  }
  if (paths.length === 0) throw new Error('engineering_scout_no_available_paths');
  return paths;
}

export function resolveRepositoryScout({ output, availablePaths, fallbackPaths = [], maximumFiles = 12 }) {
  try {
    return { paths: parseRepositoryScout({ output, availablePaths, maximumFiles }), fallbackUsed: false };
  } catch (error) {
    if (error?.message !== 'engineering_scout_no_available_paths') throw error;
    if (!Array.isArray(fallbackPaths) || fallbackPaths.some((path) => typeof path !== 'string')) {
      throw new Error('engineering_scout_fallback_invalid');
    }
    const available = new Set(availablePaths);
    const paths = [];
    const retained = new Set();
    for (const candidate of fallbackPaths.map((path) => safePath(path, 'engineering_scout_fallback'))) {
      if (!available.has(candidate) || retained.has(candidate)) continue;
      retained.add(candidate);
      paths.push(candidate);
      if (paths.length === maximumFiles) break;
    }
    if (paths.length === 0) throw error;
    return { paths, fallbackUsed: true };
  }
}

function validateGoCompilationShape(path, content) {
  if (!path.endsWith('.go')) return;
  const declarations = new Set();
  let declarationSeen = false;
  for (const line of content.split(/\r?\n/)) {
    const declaration = line.match(/^\s*(?:func|type)\s+([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (declaration) {
      declarationSeen = true;
      if (declarations.has(declaration[1])) throw new Error('engineering_manifest_go_declaration_duplicate');
      declarations.add(declaration[1]);
    }
    if (declarationSeen && /^\s*import(?:\s|\()/.test(line)) {
      throw new Error('engineering_manifest_go_import_order_invalid');
    }
  }
}

export function parseEngineeringChangeManifest({ output, role, allowedValidationCommandIds, devopsPathPolicy = null, allowDevopsNotApplicable = false }) {
  if (!engineeringRoles.has(role)) throw new Error('engineering_manifest_role_invalid');
  if (!Array.isArray(allowedValidationCommandIds) || allowedValidationCommandIds.some((id) => typeof id !== 'string')) {
    throw new Error('engineering_manifest_validation_policy_invalid');
  }
  const value = parseJsonObject(output, 'engineering_manifest', { allowExactJsonFence: true });
  exactKeys(value, ['summary', 'changes', 'validationCommandIds', 'risks'], 'engineering_manifest');
  const summary = boundedText(value.summary, 'engineering_manifest_summary', 10, 1000);
  const devopsNotApplicable = role === 'devops_engineer' && allowDevopsNotApplicable && Array.isArray(value.changes) && value.changes.length === 0;
  if (!Array.isArray(value.changes) || (!devopsNotApplicable && value.changes.length < 1) || value.changes.length > maximumManifestFiles) {
    throw new Error('engineering_manifest_changes_invalid');
  }
  const devopsPolicy = role === 'devops_engineer' ? validateDevopsPathPolicy(devopsPathPolicy) : null;
  let totalBytes = 0;
  const changes = value.changes.map((change) => {
    if (!change || typeof change !== 'object' || Array.isArray(change)) throw new Error('engineering_manifest_change_invalid');
    exactKeys(change, ['path', 'content'], 'engineering_manifest_change');
    const path = safePath(change.path, 'engineering_manifest');
    if (alwaysProtectedPathPatterns.some((pattern) => pattern.test(path))) throw new Error('engineering_manifest_path_protected');
    if (role === 'devops_engineer') {
      const deliveryPath = matchesPrefix(path, devopsPolicy.allowedPathPrefixes) || devopsPolicy.allowedRootFiles.includes(path);
      const evidencePath = matchesPrefix(path, devopsPolicy.testPathPrefixes) && testEvidencePath(path);
      if (!deliveryPath && !evidencePath) throw new Error('engineering_manifest_devops_path_forbidden');
    } else if (applicationProtectedPathPatterns.some((pattern) => pattern.test(path))) {
      throw new Error('engineering_manifest_path_protected');
    }
    if (typeof change.content !== 'string' || change.content.length === 0 || change.content.includes('\0')) {
      throw new Error('engineering_manifest_content_invalid');
    }
    const bytes = Buffer.byteLength(change.content, 'utf8');
    if (bytes > maximumFileBytes) throw new Error('engineering_manifest_file_too_large');
    if (role === 'devops_engineer') validateWorkflowContent(path, change.content);
    if (role !== 'devops_engineer') validateGoCompilationShape(path, change.content);
    totalBytes += bytes;
    return { path, content: change.content };
  });
  if (totalBytes > maximumManifestBytes) throw new Error('engineering_manifest_too_large');
  if (new Set(changes.map(({ path }) => path)).size !== changes.length) throw new Error('engineering_manifest_path_duplicate');
  if (!devopsNotApplicable && !changes.some(({ path }) => testEvidencePath(path))) throw new Error('engineering_manifest_test_evidence_required');
  if (role === 'devops_engineer' && !devopsNotApplicable) {
    if (!changes.some(({ path }) => matchesPrefix(path, devopsPolicy.allowedPathPrefixes) || devopsPolicy.allowedRootFiles.includes(path))) {
      throw new Error('engineering_manifest_implementation_required');
    }
  } else if (role !== 'devops_engineer' && !changes.some(({ path }) => !testEvidencePath(path))) throw new Error('engineering_manifest_implementation_required');
  const allowed = new Set(allowedValidationCommandIds);
  const validationCommandIds = boundedStringArray(value.validationCommandIds, 'engineering_manifest_validation', 20, 100);
  if ((devopsNotApplicable ? validationCommandIds.length !== 0 : validationCommandIds.length < 1)
    || validationCommandIds.some((id) => !allowed.has(id))) {
    throw new Error('engineering_manifest_validation_invalid');
  }
  const risks = boundedStringArray(value.risks, 'engineering_manifest_risk', 8, 500);
  return {
    schemaVersion: 1,
    role,
    disposition: devopsNotApplicable ? 'not_applicable' : 'change_required',
    summary,
    changes: changes.sort((left, right) => left.path.localeCompare(right.path)),
    validationCommandIds: [...new Set(validationCommandIds)].sort(),
    risks: [...new Set(risks)].sort(),
  };
}

export function stableManifestJson(manifest) {
  return JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    role: manifest.role,
    disposition: manifest.disposition,
    summary: manifest.summary,
    changes: manifest.changes.map(({ path, content }) => ({ path, content })),
    validationCommandIds: [...manifest.validationCommandIds],
    risks: [...manifest.risks],
  });
}
