# Closing the gap for a local coding model with a verified agent loop

Working draft, 27 December 2026. Niyama.

## Abstract

A verified agent loop has not closed the gap between a local coding model and a frontier model. The gap is largest on bigger changes. On ten harder stories the local coder failed all ten, while Claude Sonnet 5.5 behaved correctly in 29 of 30 attempts across the same ten. Splitting each story into planned slices raised the local coder to 5 of 10, and to 4 of 8 on a repeat, when Sonnet wrote the plans. With plans from the local model it got none of nine. On eight soundly graded replayed changes, the local coder behaved correctly in 19 to 22 of 24 attempts. Claude Sonnet 5.5 in Claude Code did so in 24 of 24.

One addition has a measured path toward that figure. A hosted open model writes an acceptance test before coding, and the coder retries until it passes. Simulated from saved attempts, this raises the local result from 87% to 94%; it has not been run.

All results are on a private repository, so they can be audited for method but not reproduced. A suite built from open-source code is in progress (see "A suite anyone can rerun"). The harness, method and per-arm results are in this folder.

## Question and hypothesis

The question is whether a small open-weight model can deliver bounded changes in a real repository at a quality close to a frontier model.

The hypothesis is that four things together can substitute for much of the model's missing ability:

- an agent loop that edits, runs checks and reads the results
- persistent context about the repository
- a smaller, cheaper model
- deterministic extensions that check the work and send it back

One earlier informal observation motivated it: a small hosted model with these additions performed about as well as a mid-sized one. That observation was not a controlled measurement.

## The system

A written story becomes a draft pull request through planning, coding in a sandbox, layered checks and a final review. The coder runs locally; only the two reviewing steps at the end call hosted models.

| Step | Model | Runs |
| --- | --- | --- |
| Route and plan files | qwen3-coder:30b | Local |
| Code: edit, test, read results | qwen3.6:35b, 256k context, thinking off, in an OpenHands sandbox | Local |
| Code checks and clean re-run of tests | None | Local |
| Acceptance review against the story's criteria | qwen3.6:35b (the coder's own model) | Local |
| Bug review of the diff | glm-5.3-flash | Hosted, paid |
| Final review before the pull request | gpt-oss-120b | Hosted, paid |

- **Send-backs.** When a check fails, the problems go back into the same coder conversation, for up to four rounds.
- **Advisory bug review.** It never rejects a change, because it wrongly flags some good ones. Its findings are listed on the draft pull request for a person to act on.
- **Records.** Every prompt, reply and transcript from the local models is kept on the machine.

### The evaluation harness

```mermaid
flowchart TD
  suite["Suite<br/>stories: brief, owned files,<br/>hidden tests, reference fix"] --> runner
  planner["Planner (sliced arms)<br/>Sonnet via Claude Code,<br/>or the local model reading code"] --> runner
  writer["Acceptance-test writer<br/>Sonnet or a hosted open model;<br/>test must fail on the old code"] --> runner
  runner["Runner (run-eval.mjs)<br/>picks the arm from flags, makes a git workspace<br/>at the base commit, repeats each story, records attempts"]
  runner --> loop
  loop["Agent loop (eval)<br/>builds the first message, validates each tool call,<br/>caps turns and time, sends failed checks back"]
  loop --> proxy["Model proxy (ACP code)<br/>the same proxy OpenHands calls in production;<br/>trims old tool output, retries, limits reply length"]
  proxy --> model["Model<br/>coder: qwen3.6 35b, local, on Ollama<br/>reviews and tests: hosted open models, paid"]
  loop -- tool calls --> bridge["Tool bridge (Python)<br/>runs ACP's production tool file: read, search, list,<br/>edit, git diff, run checks, report a blocker"]
  bridge --> workspace["Workspace<br/>git copy of the repository at the commit before the story"]
  workspace --> grader["Grader<br/>adds the hidden tests the coder never saw,<br/>runs them and the static checks"]
  grader --> results["Results<br/>one record per attempt, then comparison tables and dashboard"]
  classDef standin fill:#e3effb,stroke:#1f6fd1,stroke-width:2px
  class loop standin
```

The highlighted loop stands in for OpenHands. In production the same model proxy and the same tool file run inside an OpenHands agent server in a Docker sandbox. The harness does not start that server: it runs a plain loop against the proxy and the tool file, so tool behaviour and context trimming match production, while OpenHands' own conversation handling is not exercised. The frontier arm is separate: Claude Code runs the same stories with its own loop and tools, so the gap to the local coder mixes the model with its harness.

## How we measure

Every coding result is graded by tests the coder never sees. An attempt counts as clean only if those tests pass, the visible checks pass, a test was added, no placeholder code remains and nothing outside the planned files changed. "Right" means the hidden tests all pass; a 99% pass is not right.

- **Replayed changes.** Ten already-merged Go changes are rewound. The coder gets the problem and expected behaviour, never the fix. The merged change's own tests grade it. Three attempts each.
- **What replays leave out.** The planner and reviewers are skipped, and the coder is told which files to edit.
- **Reviewers.** They judge diffs as text: 11 with a known defect and 6 good ones, each judged twice. Nothing is executed.
- **Frontier comparator.** Claude Sonnet 5.5 runs the same stories through the Claude Code command line, with its own tools and loop.
- **Harder stories.** Ten further changes, each 250 to 600 lines across several packages. They came from 18 candidates; the rest could not be rebuilt or briefed fairly.

## What we tried and what happened

The coder does much better in isolation than the pipeline does end to end. Most losses happen around the model: in planning, in the harness and in weak verification.

### Live filings

Of 55 filings of one real feature request through the whole pipeline, 3 stopped before hand-off and 22 stopped in planning. The other 30 reached the coder, in 40 runs. Six runs passed validation and one produced a draft pull request. That pull request passed every check and the final review, yet the feature did not work: an inverted condition reset the user's choice. This failure led to the separate bug review. Later filings lost good work to the pipeline itself (a bug-fix round that ran past a time limit and discarded a checked change; a recovery job colliding with the run's own write). After those fixes, one filing reached a draft pull request that passes its checks. Its behaviour has not been tried by hand. These counts are a history, not an experiment: the system changed between filings.

### Replayed changes

| Run | Right, all ten (of 30) | Right, eight sound (of 24) | Clean, all ten (of 30) |
| --- | --- | --- | --- |
| Local baseline | 22 | 19 | 20 |
| Local, with empty-reply fix | 22 | 22 | 21 |
| Local, thinking off, bug send-backs | 21 | 19 | 19 |
| Claude Sonnet 5.5 in Claude Code | 24 | 24 | 24 |

An earlier first run is left out: a harness setting rewrote a dependency file and failed every attempt.

Two stories were graded unsoundly, and every Sonnet miss fell on them. One hidden test required an internal helper to survive a refactor. The other expected untyped rows to count as purchases, which its story never said. The two nearly identical thinking-on runs differ by 3 attempts on the sound stories; differences of that size are noise.

**Harder stories.** Sonnet behaved correctly in 29 of 30 attempts and passed every check in 17, mostly missing a planned file. The one behaviour miss followed a brief that left out a requirement. The local coder attempted each of the ten once, and all ten failed. Every attempt used all 120 turns and ended with code that did not build or pass its tests. Sonnet took 32 to 72 turns, with no turn limit set. Four of the harder stories were first graded wrongly, on exact wording, a helper name or a missing requirement. Three were repaired after Sonnet failed them, which favours Sonnet.

**Without checks.** With no way to build or test, Sonnet behaved correctly in all 24 attempts on the sound stories, the same as with checks. Checks added nothing to its behaviour on these small changes. The local coder without checks got 15 of 24 sound attempts right, against 19 with them. It passed every check in 8 of 30 attempts, against 19. So the loop helps the weaker model, though 4 attempts is only just above chance variation.

**Slicing.** Sonnet read the old code and each harder story, then split it into 4 to 7 slices in prose, without code. The local coder did the slices in order, each in a fresh conversation, with up to 80 turns each. It never saw the hidden tests, and neither did the planner. The finished change behaved correctly on 5 of 10 stories, against none of 29 unsliced attempts. Four of the five misses failed only one to three hidden tests, each on a rule the story states. The fifth left code that did not build. As a control, one unsliced attempt per story was allowed 400 turns. None of the ten was correct: four stopped near 275 turns on a message limit in the test setup, and six finished on their own, still wrong. Planning cost about $0.69 a story at list price. A sliced story took the local coder 24 to 89 minutes. A second pass with Sonnet's plans got 4 of 8 stories right before it was stopped.

With plans from the local model itself, none of nine stories was right. It planned each story in 1 to 7 minutes, but one plan put eight files into a single slice and another story never got a valid plan. The nearest misses failed 1 to 10 percent of hidden tests. So the plan matters as much as the slicing.

A third plan, made with no model, split each story into one slice per source file with its test, dependencies first. On the first two stories it passed 56% and 99% of hidden tests, so neither was right, and a story took up to 226 minutes. It was stopped after two stories. File-by-file is too crude: each file is written without the story's rules in mind.

**Acceptance tests written before coding.** Sonnet wrote one per harder story from the story text and the old code. Eight of ten were usable, six of those also pass the real merged change, and only those six are given to the coder. Three tests rejected the real change and one story never got a usable test, so the verifier can be tested on six stories, not ten. With Sonnet's slices, a final stage against the test, and one attempt per story, the local coder got 4 of 6 right (4 stories), against 6 of 11 attempts on the same six stories without the test. On five stories it scored the same or higher: one story rose from 93% to 98% of hidden tests and another went from 95% on one attempt to all tests passing. The sixth fell from right to 60% after three slices hit the turn limit and the finishing stage ran out of time. One attempt per story cannot separate a real gain from variation, so this is a promising signal, not a result.

Other observations:

- **Empty replies.** The model sometimes spent its whole output limit thinking and returned nothing. Retrying with thinking off took the worst-hit change from 0 of 3 to 2 of 3.
- **Offsetting losses.** Two other changes fell by two attempts and one. A with-and-without test was paused after one pair, so a harmful effect is not ruled out.
- **Capability versus consistency.** Across the last two runs, 41 of 60 attempts were clean and all ten changes were solved at least once.

### Speed and thinking

Sonnet took a median of 73 seconds an attempt, about $11 for 30 attempts at list prices. The local coder with thinking off took a median of 6.5 minutes. Turning thinking off was tested on the six hardest of the ten stories, three attempts each. It cut total time from 421 to 123 minutes, with 12 of 18 behaving correctly against 11 of 18. Over all ten stories the saving was smaller, 426 minutes down to 262.

### Repository context

A repository recipe plus similar past changes made no difference. Both arms reached 16 of 21 correct and 14 of 21 clean, and the test was then stopped.

### Acting on bug findings

Sending findings back to the local coder happened 12 times in 30 attempts. It fixed one attempt and broke one, so production now lists findings on the pull request instead. A hosted model, glm-5.3-flash, was then tested as the fixer. Over 30 attempts it acted 14 times, fixed 1 and broke none, using 2.9 million input tokens. Correct attempts rose from 26 to 27, which does not justify turning it on.

### A hosted model writes the test first

glm-5.3 writes one acceptance test per story from the story and the old code. Each test is then run against the merged change and against saved attempts with known results. The second version also sees type definitions and existing tests, and rejects its own broken setup.

| Measure, two tests per story | First version | Second version |
| --- | --- | --- |
| Tests that accept the merged change | 9 of 20 | 15 of 20 |
| Wrong attempts those tests rejected | 17 of 22 | 32 of 41 |
| Right attempts those tests rejected | 0 of 90 | 12 of 133 |

Production cannot tell a bad test from a good one. Counting every usable second-version test, 44 of 166 right attempts were rejected. A test can therefore steer retries but should never block a pull request. Simulated on the eight sound stories, retrying up to three times until the test passes raises correct behaviour from 87% to 94%. The starting figure pools all saved local attempts. The writer was also improved using these same stories, so the gain is likely optimistic.

### Reviewers

| Reviewer and prompt | Defects caught | Good diffs wrongly flagged |
| --- | --- | --- |
| glm-5.3-flash, hunt for bugs | 20 of 22 | 3 of 12 |
| glm-5.3-flash, bugs, plus full files | 22 of 22 | 7 of 12 |
| glm-5.3-flash, check acceptance criteria | 17 of 22 | 3 of 12 |
| gpt-oss-120b, hunt for bugs | 12 of 21 | 5 of 12 |
| gpt-oss-120b, check acceptance criteria | 12 of 19 | 2 of 11 |

Totals below 22 or 12 reflect calls that errored. Asking a reviewer to find faults worked better for glm-5.3-flash than asking whether criteria were met.

### Send-back rounds

Of 40 logged live runs, 35 were never sent back, 3 were sent back once and 2 twice. None reached the limit of four. The one later run that did was blocked by the plan, so more rounds would not have helped. These runs span several versions of the system.

### Smaller findings

- A local model writing tests before coding is built but switched off: it raised false alarms in 3 of 17 trials.
- Changing the coder model mattered: in an earlier task set, qwen3.6:35b solved 9 tasks on every attempt against 5 for qwen3-coder:30b.
- Tool design matters on long files. Outlines on large reads and failure-first test output removed repeated re-reading.

## A suite anyone can rerun

Every result above is on a private repository, so a reader can audit the method but cannot reproduce the numbers. We are building a same-shape suite from the merged history of an open-source Go project, using the same builder (`harness/evals/replay/make-suite.mjs`, now able to replay single commits as well as pull requests), graders and arms.

Two repositories were checked. wireguard-go (MIT) gave only 3 usable stories from 20 candidates, because many of its changes are refactors or speed-ups that no test tells apart, and older ones no longer link on current Go. The standalone kubectl mirror (Apache 2.0) has 96 changes since 2021 that add code and tests at 150 to 700 lines, 38 of them from 2025 to 2026. The 2026 changes are newer than most models' training data, which limits the contamination that a well-known public repository otherwise carries. The remaining steps are writing briefs from commit messages without revealing the fix, a fairness check, and running the same arms.

### First reproducible numbers: kubectl

The suite is 28 changes to the standalone kubectl mirror (Apache 2.0), 150 to 700 Go lines each, taken from 2025 to 2026 commits. The suite check requires that the real change passes every hidden test and the untouched code fails them. Of 30 candidates two were dropped after that check: one change does not build against its own module file, and one has a test that fails on the real change.

Briefs were written by Sonnet from the commit message, the source change and the hidden tests, and a fairness check loops until every name the tests use is stated in the brief. That makes them more precise than our private briefs, so absolute scores are probably higher than on real, vaguer tasks; comparisons between arms are unaffected. Stories, commit hashes and briefs are in `kubectl/stories.json`.

| Arm | Right (of 28) | Clean | Mean hidden-test pass | Mean minutes |
| --- | --- | --- | --- | --- |
| Claude Sonnet 5.5 in Claude Code, its own tools | 26 | 21 | 99% | 1.6 |
| Local coder (qwen3.6 35B), loop on, unsliced | 16 | 11 | 70% | 10.8 |

One attempt per story. The local coder got no story that Sonnet missed. Of its 12 misses, 5 scored 0% of hidden tests and 7 scored 50% to 92%, and 10 of the 12 stopped at the 120-turn cap. With 28 stories the local rate of 57% has a 95% interval of about 38% to 74%.

The slicing arm (Sonnet plans the slices, the local coder implements them) is running on the 12 misses, with an unsliced repeat of the same 12 as the control. Stories picked because they failed once improve on a rerun partly by chance, so the repeat is what any slicing gain is measured against. Results will be added here.

To rebuild the suite, clone the kubectl mirror, then run `harness/evals/replay/make-suite.mjs` on `kubectl/stories.json`. Contamination caveat: kubectl is public and models have seen older versions of it; the 2026 commits are newer than most training data.

## Related work

[TokenEconomizer](https://github.com/microsoft/TokenEconomizer) ([paper](https://arxiv.org/abs/2610.22732)) wraps coding agents with similar machinery, aimed at cost rather than capability. It learns short repository facts from past sessions, removes unused tools and stops stuck runs. It reports 18 to 31% lower cost on SWE-Bench tasks, with pass rates changing by -1.0 to +2.6 points. It tested frontier models only, so it does not say whether learned context helps a weak one. We checked its stuck-run budget against 60 of our replay attempts. It would have stopped 3 failing attempts and 3 successful ones.

This section rests on the project's README and part of the paper. A proper literature review of agent verification, best-of-N selection and retrieval-augmented coding is still to be done.

## Limits of the evidence

Nothing here yet supports a general claim.

- One repository, and mostly one language in the graded tasks.
- Ten tasks with three attempts cannot detect small effects; differences of three attempts occur by chance.
- The frontier model runs in its own tool, so the gap mixes the model with its harness.
- The live story is one feature, repeated while the system kept changing, so its counts are a history rather than an experiment.
- The reviewer cases are few, and some defects were planted by hand.
- Passing hidden tests does not prove a change is correct or maintainable.
- The people building the system also wrote the tasks and graders.
- The unsound stories were found only because the frontier model failed them. Stories it passes have not had the same scrutiny.
- The eight sound stories no longer separate strong setups: Sonnet scores full marks on them.

## Next experiments

| Arm | Adds | Result on the ten stories (behaviour right) |
| --- | --- | --- |
| 1 | Local coder with no checks | Frontier: 27 of 30. Local: 16 of 30 |
| 2 | Code checks, tests and send-backs | 22 of 30 |
| 3 | Hosted bug review | Send-back: 21 of 30, no gain. Hosted fixer: 26 to 27 of 30 |
| 4 | Repository recipe and similar past changes | No effect: 16 of 21 with and without |
| 5 | Acceptance test written first, coder must pass it | 4 of 6 right on the six stories with a fair test, against 6 of 11 attempts without; one attempt each |
| 6 | A frontier model alone | 24 of 30; 29 of 30 on the harder stories |

- **Leakage control.** Recipes and examples come only from history older than the task being tested.
- **Paired measurement.** Each attempt is also graded just before the bug review speaks, so its effect is seen within the same attempt.
- **Training.** Fine-tuning on past changes is deferred; much of that code was written by commercial models whose terms restrict training on their output.

**Status, 27 December.** Slicing with Sonnet's plans is the only setup so far that gets the local coder anywhere on the harder stories (about half). A verifier is built: a stronger model writes an acceptance test from the story before coding, checked against the old code, and the coder must pass it. The next arms, each reported as stories right of ten, hidden-test pass rate, minutes and hosted cost, are: Sonnet plans plus acceptance test; behaviour-based slices plus acceptance test; the test written by a hosted open model, then by the local model; and last the planner swapped to the local model. The open-source suite follows.
