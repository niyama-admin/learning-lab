// A local reviewer for a coder's finished candidate (ACP-333). Every mechanical gate can pass on a change that does not do the job: an earlier run
// added a financial-year picker whose selection reached no data call, and its tests exercised pasted copies of its own helpers. The hosted
// Founder Twin is the independent reviewer for that; this one runs on the local model, costs nothing, and sends what is unmet back to the same
// conversation so the coder can finish. It is advisory: any failure of the reviewer itself yields no problems and never fails a run.
export const builtInCriterion = 'Every test added imports and exercises the real code under test; no test pastes a copy of a function into the test file.';
const maximumPatchCharacters = 120_000;
// Criteria about the delivery record, not the code: no edit by the coder can satisfy them. Live (an earlier run, an earlier run) the reviewer reported two of
// them unmet every time and sent the coder back for them. The delivery step and the Founder Twin check them.
const deliveryRecord = /\bpull request\b|\bcommit message\b|\b(?:base|head) SHA\b|\bmanifest digest\b|\btraces? to the (?:accepted|approved)\b|\btraceab/i;
export const codeCriteria = (criteria) => criteria.filter((criterion) => !deliveryRecord.test(criterion));

export const reviewSchema = Object.freeze({
  type: 'object', additionalProperties: false, required: ['criteria'],
  // The fields are in the order the model should think in: what code would have to exist for the criterion to be true, whether the diff contains
  // exactly that, and only then the verdict. Asked only "is it met?", the model said yes to an earlier run's unwired picker four times in five.
  properties: { criteria: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['criterion', 'code_that_must_exist', 'found_in_diff', 'met', 'gap'],
    properties: { criterion: { type: 'string' }, code_that_must_exist: { type: 'string' }, found_in_diff: { type: 'string' }, met: { type: 'boolean' }, gap: { type: 'string' } } } } },
});

export const reviewInstructions = [
  'You review a code change against its acceptance criteria. You are shown the story, the acceptance criteria and the complete diff of the change. Act as a sceptic whose job is to find what is missing.',
  'For each criterion, in order, fill in:',
  '- `code_that_must_exist`: concretely, what code would have to be in this change for the criterion to be true. Name the functions, calls, queries or components that must use or receive the value, as a developer reading the story would. For example, if a value is selected and the criterion says it is applied to API calls, say which calls must be passed that value.',
  '- `found_in_diff`: quote the exact added line (with its file) that does each thing you listed, one per thing. For anything you list that the diff does not do, write "NOT IN DIFF" for it. A value that is only stored, displayed or passed to the component that sets it does not count as applying it.',
  '- `met`: true only if every thing you listed is found in the diff; any "NOT IN DIFF" means false.',
  '- `gap`: for an unmet criterion, one or two sentences on what is missing and where it should go; empty for a met one.',
  'Keep every field short: `code_that_must_exist` and `found_in_diff` at most three short lines each (quote only the key line), `gap` at most two sentences.',
  'Judge only the part this change is responsible for. Assume the existing backend and existing endpoints behave as the story describes: do not ask for backend changes, new endpoints, mocks or new tests unless a criterion is itself about them. A criterion that a value reaches the calls that need it is met when the diff passes it to each such call the story names or implies, even if you cannot see the server side.',
  'Do not assume code outside the diff does the work. A criterion about tests is met only if the tests import and exercise the real code, not copies of it.',
  'Return one entry per criterion, in order, copying the criterion text exactly.',
].join('\n');

export function reviewInput({ brief, criteria, patch }) {
  const diff = patch.length > maximumPatchCharacters ? `${patch.slice(0, maximumPatchCharacters)}\n[diff cut at ${maximumPatchCharacters} characters]` : patch;
  return [`# Story and brief\n${String(brief ?? '').slice(0, 12_000)}`, `# Acceptance criteria\n${criteria.map((criterion, index) => `${index + 1}. ${criterion}`).join('\n')}`, `# Diff\n${diff}`].join('\n\n');
}

/**
 * Problems for the unmet criteria, as `continuationMessage` lists them. A verdict belongs to the criterion at its position: the model was asked
 * to copy each criterion's text, and it sometimes numbers or paraphrases it, which must not make an unmet criterion disappear.
 */
export function problemsFromReview(output, criteria) {
  let parsed;
  try { parsed = JSON.parse(output); } catch { return []; }
  const verdicts = Array.isArray(parsed?.criteria) ? parsed.criteria : [];
  return verdicts.slice(0, criteria.length)
    .map((verdict, index) => ({ verdict, criterion: criteria[index] }))
    .filter(({ verdict }) => verdict && verdict.met === false)
    .map(({ verdict, criterion }) => `Acceptance criterion not met: "${criterion}". ${String(verdict.gap ?? '').trim().slice(0, 400)}`.trim());
}

export function createAcceptanceReviewer({ gateway, log = () => {}, maximumOutputTokens = 9000 }) {
  return async function review({ model, brief, acceptanceCriteria, patch }) {
    if (!patch?.trim()) return { problems: [] };
    const criteria = [...codeCriteria(acceptanceCriteria), builtInCriterion];
    try {
      const reply = await gateway.createDraft({ model, role: 'acceptance_reviewer', instructions: reviewInstructions, input: reviewInput({ brief, criteria, patch }),
        maxOutputTokens: maximumOutputTokens, requestPolicy: { maximumAttempts: 2, requestTimeoutMs: 900_000 }, structuredOutput: { schema: reviewSchema } });
      const problems = problemsFromReview(reply.output, criteria);
      log('info', 'local_acceptance_review', { criteria: criteria.length, unmet: problems.length });
      return { problems };
    } catch (error) {
      log('warning', 'local_acceptance_review_unavailable', { reason: String(error?.message ?? 'error').slice(0, 80) });
      return { problems: [] };
    }
  };
}
