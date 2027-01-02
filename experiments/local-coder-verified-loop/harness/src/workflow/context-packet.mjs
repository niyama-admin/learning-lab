import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`context_${name}_required`);
  return value.trim();
}

export function deriveFeatureBrief(requirement) {
  return {
    founderRequirement: requireText(requirement, 'founder_requirement'),
    scopeHypotheses: [],
    unknowns: ['Target user, success measure, and non-goals require confirmation unless stated by the founder.'],
    acceptanceHypotheses: [],
  };
}

export function selectPrinciplePackFiles({ policy, role, repositoryCapabilities = [] }) {
  const rule = policy.rolePacketRules?.[role];
  if (!rule) throw new Error('context_role_not_defined');
  const disciplineFiles = rule.principlePacks.flatMap((pack) => policy.principlePackFiles?.[pack] ?? []);
  const sharedFiles = policy.sharedPrinciplePackFiles ?? [];
  const roleFiles = policy.rolePrinciplePackFiles?.[role] ?? [];
  const referenceFiles = policy.roleReferenceFiles?.[role] ?? [];
  const allowedCapabilities = new Set(rule.repositoryCapabilityPacks ?? []);
  const selectedCapabilities = [...new Set(repositoryCapabilities.filter((capability) => allowedCapabilities.has(capability)))];
  const maximumCapabilityPacks = rule.maximumCapabilityPacks ?? selectedCapabilities.length;
  if (selectedCapabilities.length > maximumCapabilityPacks) throw new Error('context_capability_pack_limit_exceeded');
  const capabilityFiles = selectedCapabilities
    .flatMap((capability) => policy.repositoryCapabilityPackFiles?.[capability] ?? []);
  return [...new Set([...sharedFiles, ...roleFiles, ...disciplineFiles, ...referenceFiles, ...capabilityFiles])];
}

export function deriveRepositoryCapabilitiesForRole({ policy, role, repositoryCapabilities = [] }) {
  const rule = policy.rolePacketRules?.[role];
  if (!rule) throw new Error('context_role_not_defined');
  const available = new Set(repositoryCapabilities);
  const maximum = rule.maximumCapabilityPacks ?? 0;
  return (rule.repositoryCapabilityPacks ?? []).filter((capability) => available.has(capability)).slice(0, maximum);
}

export async function loadPrinciplePackContents(files) {
  return Promise.all(files.map(async (file) => {
    const allowedPrefix = typeof file === 'string' && (file.startsWith('principle-packs/') || file.startsWith('reference-context/agent-guides/'));
    if (!allowedPrefix || file.includes('..') || file.includes('\\')) {
      throw new Error('context_principle_file_invalid');
    }
    return {
      file,
      content: await readFile(new URL(`../../${file}`, import.meta.url), 'utf8'),
    };
  }));
}

/** The founder-approved learned practices for one repository and role (ACP-322). */
export function learnedPracticesFile(namespace, role) {
  if (!/^[a-z0-9][a-z0-9._-]{0,120}$/.test(namespace ?? '') || !/^[a-z][a-z0-9_]{1,63}$/.test(role ?? '')) throw new Error('context_learned_practices_scope_invalid');
  return `principle-packs/learned/${namespace}/${role.replaceAll('_', '-')}.md`;
}
const maximumLearnedPracticesCharacters = 8000;
async function readOptional(file) {
  try { return await readFile(new URL(`../../${file}`, import.meta.url), 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function loadRoleInstructionBundle({ policy, role, repositoryCapabilities = [], includeProvenance = false, learnedNamespace = null, readLearned = readOptional }) {
  const documents = await loadPrinciplePackContents(selectPrinciplePackFiles({ policy, role, repositoryCapabilities }));
  // A repository's learned practices join its role bundle once the founder has
  // merged them; another repository's never do.
  if (learnedNamespace) {
    const file = learnedPracticesFile(learnedNamespace, role);
    const content = await readLearned(file);
    if (content !== null) {
      if (content.length > maximumLearnedPracticesCharacters) throw new Error('context_learned_practices_too_large');
      documents.push({ file, content });
    }
  }
  const content = documents.map(({ file, content: body }) => {
    const provenance = includeProvenance ? ` (sha256:${createHash('sha256').update(body).digest('hex')})` : '';
    return `# Mandatory policy source: ${file}${provenance}\n\n${body.trim()}`;
  }).join('\n\n');
  if (content.length > policy.safety.maximumPrincipleCharacters) throw new Error('context_principle_bundle_too_large');
  return content;
}

export function createRoleContextPacket({ policy, principlePacks = {}, role, featureBrief, artifacts = [], repositoryProfile, repositoryCapabilities = [] }) {
  const rule = policy.rolePacketRules?.[role];
  if (!rule) throw new Error('context_role_not_defined');
  const safeArtifacts = artifacts.filter((artifact) => rule.sourceTypes.includes(artifact.type));
  if (safeArtifacts.some((artifact) => !artifact.digest || artifact.containsSecret || artifact.hiddenReasoning || artifact.rawSensitiveContent)) {
    throw new Error('context_artifact_not_governed');
  }
  return {
    role,
    featureBrief,
    repositoryProfile: requireText(repositoryProfile, 'repository_profile'),
    artifacts: safeArtifacts.slice(0, rule.maximumArtifacts),
    principles: rule.principlePacks.flatMap((pack) => principlePacks[pack] ?? policy.principlePacks[pack] ?? []).flat(),
    principleFiles: selectPrinciplePackFiles({ policy, role, repositoryCapabilities }),
    unknowns: featureBrief.unknowns,
    requiresFounderResponse: false,
  };
}
