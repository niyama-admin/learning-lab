// A bug-hunting review of a coder's candidate by a hosted model, after every other check has passed. The local acceptance review misses faults
// that only show when values are followed through the code (an earlier run shipped an inverted year selector that it and the Founder Twin accepted).
// Measured on code as an artifact, this prompt with glm-5.3-flash caught 20 of 22 defects and flagged 3 of 12 good changes. Because of those
// false alarms it only advises: it sends findings back a bounded number of times, never rejects a candidate, and its own failure is silent.
import { createHash } from 'node:crypto';

import { codeCriteria } from './local-acceptance-review.mjs';

export const defaultDefectModel = 'glm-5.3-flash';
export const maximumDefectRounds = 2;
const maximumPatchCharacters = 120_000;
const maximumFindings = 5;

export const defectSchema = Object.freeze({
  type: 'object', additionalProperties: false, required: ['walkthrough', 'defects'],
  properties: {
    walkthrough: { type: 'string' },
    defects: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['where', 'what', 'consequence'],
      properties: { where: { type: 'string' }, what: { type: 'string' }, consequence: { type: 'string' } } } },
  },
});

export const defectInstructions = [
  'You hunt for defects in a code change. You are given the story, its acceptance criteria and the change.',
  'First, in `walkthrough`, go through each behaviour the story requires and each thing a user can do, and say what the changed code actually does for it: follow values from where they are set to where they are used, evaluate each new condition for the true and the false case, and check every place that should receive a value does.',
  'Then list in `defects` only real faults you can point to: behaviour that is wrong, missing or contradicts the story, or tests that do not exercise the real code. Give where, what and the consequence for the user. Do not report style, naming, missing extras, or anything you are only guessing. If the change does what the story asks, return an empty list.',
].join('\n');

export function defectInput({ brief, acceptanceCriteria, patch }) {
  const diff = patch.length > maximumPatchCharacters ? `${patch.slice(0, maximumPatchCharacters)}\n[diff cut at ${maximumPatchCharacters} characters]` : patch;
  return [`# Story\n${String(brief ?? '').slice(0, 20_000)}`, `# Acceptance criteria\n${codeCriteria(acceptanceCriteria).join('\n')}`, `# Diff\n${diff}`].join('\n\n');
}

export function createDefectReviewer({ gateway, model = defaultDefectModel, log = () => {} }) {
  return async function review({ brief, acceptanceCriteria, patch }) {
    try {
      const reply = await gateway.createDraft({ model, role: 'defect_reviewer', instructions: defectInstructions, input: defectInput({ brief, acceptanceCriteria, patch }),
        maxOutputTokens: 9_000, reasoningEffort: 'low', requestPolicy: { maximumAttempts: 2, requestTimeoutMs: 180_000 },
        structuredOutput: { name: 'submit_review', description: 'Submit the review.', schema: defectSchema } });
      const defects = JSON.parse(reply.output).defects;
      const problems = (Array.isArray(defects) ? defects : []).slice(0, maximumFindings)
        .map((defect) => `${defect?.where}: ${defect?.what} Consequence: ${defect?.consequence}`.slice(0, 700));
      log('info', 'local_defect_review', { model, findings: problems.length, inputTokens: reply.inputTokens ?? 0, outputTokens: reply.outputTokens ?? 0 });
      return { problems };
    } catch (error) {
      log('warning', 'local_defect_review_unavailable', { model, reason: String(error?.message ?? 'error').slice(0, 80) });
      return { problems: [] };
    }
  };
}

/**
 * One run's use of the reviewer: an unchanged candidate is not reviewed again (the coder looked and kept it), and after `maximumRounds`
 * lots of findings the candidate goes on as it is.
 */
export function defectRounds(review, { maximumRounds = maximumDefectRounds, log = () => {} } = {}) {
  const seen = new Set();
  let sent = 0;
  return async function next(candidate) {
    if (sent >= maximumRounds || !candidate.patch?.trim()) return { problems: [] };
    const digest = createHash('sha256').update(candidate.patch).digest('hex');
    if (seen.has(digest)) return { problems: [] };
    seen.add(digest);
    const { problems } = await review(candidate);
    if (problems.length) { sent += 1; log('info', 'local_defect_review_sent_back', { round: sent, maximumRounds, findings: problems.length }); }
    return { problems };
  };
}

/** The findings as a checklist for the draft pull request. They are a model's reading of a diff, so nothing in them may mention, link or forge markers. */
export function reviewFindingsMarkdown(findings) {
  const plain = (value) => String(value).replace(/\s+/g, ' ').replace(/<!--/g, '&lt;!--').replace(/@(?=[A-Za-z0-9_])/g, '@\u200b').trim();
  return [
    `## Bug review: ${findings.length} finding${findings.length === 1 ? '' : 's'} to act on`,
    'A second model read this diff and reports these possible faults. It is sometimes wrong. Nothing was changed in response: keep this pull request in draft until each one is fixed or dismissed.',
    '', ...findings.map((finding) => `- [ ] ${plain(finding)}`),
  ].join('\n');
}

