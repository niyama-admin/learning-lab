/**
 * Closes the loop around a local coder run (ACP-333). The run used to end the moment the coder said it was finished, and a
 * candidate the plan check then refused started over from nothing, through a new clone or a governed retry. an earlier run's coder said
 * it was finished with every validation passing, the planned test untouched and two "for now, sample years" stubs in App.tsx.
 * ReAct feeds the gate's verdict back as the next observation; this does the same: while the plan has gaps and time is left, the
 * gaps go to the same conversation, with its history and its edits, and the coder carries on.
 */
export const maximumContinuations = 4;
export const minimumRemainingMilliseconds = 600_000;

export function continuationMessage(problems, stage) {
  // Used by the eval only: production posts defect findings on the pull request. The coder judges each finding instead of obeying it.
  if (stage === 'defects') {
    return [
      'Your candidate passes the checks. Before ACP delivers it, a second reviewer read the diff and reported these possible faults. The reviewer is sometimes wrong. Your edits are kept in the workspace: do not start over.',
      '', 'Possible faults:', ...problems.map((problem) => `- ${problem}`),
      '', 'For each one, read the code it names and decide whether it is real. Fix the real ones with the smallest change, add or correct a test that would have caught it, and run every required validation command again. Leave the code as it is for a finding that is wrong, or that needs a file you may not write, and say why in one line; do not search for a way around your file limits. Make no other change. You have about half an hour.',
    ].join('\n');
  }
  return [
    'You stopped, but ACP will not deliver this candidate yet. Your edits are kept in the workspace: do not start over, and do not rewrite files you have already changed.',
    '', 'What is still missing:', ...problems.map((problem) => `- ${problem}`),
    '', 'Read the lines you need before editing, keep every find to one to three lines, write real code (no mock, placeholder or sample data), then run every required validation command again. Stop only when ACP reports no gaps.',
  ].join('\n');
}

const ended = (state) => ['finished', 'completed'].includes(state?.execution_status);

/**
 * `round` is `{ state, events, settled }` from the conversation's last wait. `gaps()` returns `{ problems }` for the workspace as
 * it is now, `send(text)` posts the follow-up and starts the run, and `wait()` waits for that run and returns the next round, or
 * `{ early }` when the run must end. Only a conversation that finished is asked again: an error, a stuck or a stopped one is not.
 */
export async function continueWhilePlanned({ round, deadline, now, gaps, send, wait, log = () => {}, maximumRounds = maximumContinuations, minimumRemaining = minimumRemainingMilliseconds }) {
  let current = round;
  let rounds = 0;
  while (rounds < maximumRounds) {
    // A candidate that settled while the conversation is still open is as ready to be checked as a finished one.
    if (current.early || current.stalled || !(ended(current.state) || current.settled)) break;
    if (now() > deadline - minimumRemaining) break;
    const { problems, stage } = await gaps();
    if (!problems.length) break;
    rounds += 1;
    log('info', 'local_runner_continuation', { round: rounds, maximumRounds, problems: problems.length });
    await send(continuationMessage(problems, stage));
    const next = await wait();
    if (next.notResumed) { log('warning', 'local_runner_continuation_not_resumed', { round: rounds }); break; }
    current = next;
  }
  return { ...current, rounds };
}
