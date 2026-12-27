import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

import { loadPrinciplePackContents, selectPrinciplePackFiles } from './context-packet.mjs';

export const compactManifestFile = 'principle-packs/compact/manifest.json';
const preamble = '(preamble)';
const sourceHeader = /^# Mandatory policy source: (\S+) \(sha256:([a-f0-9]{64})\)$/gm;

function fail(code) { throw new Error(code); }
function digest(content) { return createHash('sha256').update(content).digest('hex'); }
function repositoryUrl(file) { return new URL(`../../${file}`, import.meta.url); }

/** Splits a pack into its preamble and verbatim `##` sections; `###` content stays with its parent. */
export function splitPrincipleSections(markdown) {
  const lines = markdown.replaceAll('\r\n', '\n').trimEnd().split('\n');
  const sections = [{ heading: preamble, lines: [] }];
  for (const line of lines) {
    if (line.startsWith('## ')) sections.push({ heading: line.slice(3).trim(), lines: [line] });
    else sections.at(-1).lines.push(line);
  }
  return sections.map(({ heading, lines: body }) => ({ heading, text: body.join('\n').trim() })).filter(({ text }) => text);
}

function tierRank(manifest, tier) {
  const rank = manifest.tiers?.[tier]?.rank;
  if (!Number.isInteger(rank)) fail('compact_principle_tier_unknown');
  return rank;
}

function includedAt(manifest, rule, tier) {
  return typeof rule.tier === 'string' && tierRank(manifest, rule.tier) <= tierRank(manifest, tier);
}

function bundleFiles({ policy, role, capability }) {
  return selectPrinciplePackFiles({ policy, role, repositoryCapabilities: [capability] });
}

export function compactBundlePath({ role, capability, tier }) {
  return `principle-packs/compact/${role.replaceAll('_', '-')}/${capability}.${tier}.md`;
}

export function compactPrincipleTierForModel(manifest, model) {
  return Object.hasOwn(manifest.models ?? {}, model) ? manifest.models[model] : undefined;
}

/**
 * Returns every reason the manifest fails to account for a selected source
 * section. A mandatory section must be either included at a tier or omitted
 * with a named enforcing owner; stale headings are rejected so source edits
 * force a manifest review.
 */
export function validateCompactManifest({ manifest, policy, documents }) {
  const problems = [];
  const owners = new Set(Object.keys(manifest.owners ?? {}));
  const smallest = Object.entries(manifest.tiers ?? {}).sort(([, a], [, b]) => a.rank - b.rank)[0]?.[0];
  const files = new Set(manifest.bundles.flatMap((bundle) => bundleFiles({ policy, ...bundle })));
  for (const file of files) {
    const rules = manifest.sections?.[file];
    if (!rules) { problems.push(`${file}: no section rules`); continue; }
    const headings = splitPrincipleSections(documents.get(file)).map(({ heading }) => heading);
    for (const heading of headings) {
      const rule = rules[heading];
      if (!rule) { problems.push(`${file} › ${heading}: unassigned`); continue; }
      if (rule.tier !== undefined && !manifest.tiers?.[rule.tier]) problems.push(`${file} › ${heading}: unknown tier ${rule.tier}`);
      if (rule.owner !== undefined && !owners.has(rule.owner)) problems.push(`${file} › ${heading}: unknown owner ${rule.owner}`);
      if (rule.tier === undefined && rule.owner === undefined) problems.push(`${file} › ${heading}: needs a tier or owner`);
      if (rule.tier !== undefined && rule.tier !== smallest && rule.owner === undefined) problems.push(`${file} › ${heading}: needs an owner for smaller tiers`);
      if (heading !== preamble && rule.tier !== undefined && (rules[preamble]?.tier === undefined
        || tierRank(manifest, rules[preamble].tier) > tierRank(manifest, rule.tier))) problems.push(`${file} › ${heading}: included without its preamble`);
    }
    for (const heading of Object.keys(rules)) if (!headings.includes(heading)) problems.push(`${file} › ${heading}: stale heading`);
  }
  return problems;
}

/** Deterministically renders one compact bundle from verbatim source sections. */
export function compileCompactBundle({ manifest, policy, documents, role, capability, tier }) {
  const omitted = new Map();
  const sources = bundleFiles({ policy, role, capability }).map((file) => {
    const content = documents.get(file);
    const kept = [];
    for (const { heading, text } of splitPrincipleSections(content)) {
      const rule = manifest.sections[file][heading];
      if (includedAt(manifest, rule, tier)) kept.push(text);
      else {
        const byFile = omitted.get(rule.owner) ?? new Map();
        const name = file.replace(/^.*\//, '');
        byFile.set(name, [...(byFile.get(name) ?? []), heading === preamble ? '(entire file)' : heading]);
        omitted.set(rule.owner, byFile);
      }
    }
    return kept.length ? `# Mandatory policy source: ${file} (sha256:${digest(content)})\n\n${kept.join('\n\n')}` : undefined;
  }).filter(Boolean);
  const omissions = [...omitted.entries()].map(([owner, byFile]) => `- \`${owner}\`: ${manifest.owners[owner]} ${[...byFile.entries()].map(([name, headings]) => `${name}: ${headings.join('; ')}`).join('. ')}.`);
  const bundle = [
    `# Compact ${role} policy bundle (${capability}, ${tier})`,
    `Generated by ${manifest.generator} from ${compactManifestFile}; do not edit. Every section is copied verbatim from its mandatory source. Omitted sections still apply: the named owner enforces them, so do not produce their artifacts yourself.`,
    ...sources,
    '# Omitted sections and enforcing owners',
    ...omissions,
  ].join('\n\n').concat('\n');
  if (bundle.length > manifest.tiers[tier].maximumCharacters) fail('compact_principle_bundle_too_large');
  return bundle;
}

export async function loadCompactManifest() {
  return JSON.parse(await readFile(repositoryUrl(compactManifestFile), 'utf8'));
}

export async function loadCompactSourceDocuments({ manifest, policy }) {
  const files = [...new Set(manifest.bundles.flatMap((bundle) => bundleFiles({ policy, ...bundle })))];
  return new Map((await loadPrinciplePackContents(files)).map(({ file, content }) => [file, content]));
}

/**
 * Loads the checked-in compact bundle for a local model tier. The bundle is
 * reused as compiled; the runtime only re-hashes its sources and fails closed
 * when any source changed after compilation.
 */
export async function loadCompactRoleInstructionBundle({ manifest, policy, role, capability, tier, readText = (file) => readFile(repositoryUrl(file), 'utf8') }) {
  if (!manifest.bundles.some((bundle) => bundle.role === role && bundle.capability === capability) || !manifest.tiers?.[tier]) fail('compact_principle_pack_unavailable');
  const bundle = await readText(compactBundlePath({ role, capability, tier }));
  const expected = bundleFiles({ policy, role, capability });
  const recorded = new Map([...bundle.matchAll(sourceHeader)].map(([, file, hash]) => [file, hash]));
  if (recorded.size < 1 || [...recorded.keys()].some((file) => !expected.includes(file))) fail('compact_principle_pack_stale');
  for (const [file, hash] of recorded) if (digest(await readText(file)) !== hash) fail('compact_principle_pack_stale');
  if (bundle.length > manifest.tiers[tier].maximumCharacters) fail('compact_principle_bundle_too_large');
  return bundle;
}
