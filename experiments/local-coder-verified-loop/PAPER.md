# Closing the gap for a local coding model with a verified agent loop

Working draft, 2 January 2027. Niyama.

## Summary

**The gap is not closed.** A local open-weight coder (qwen3.6 35B), given an agent loop that runs checks, still trails Claude Sonnet 5.5 on real repository changes, and the gap grows with the size of the change. The best local results so far needed a frontier model to plan the work, and another to write a test for it. So the thesis, that context, a loop and deterministic checks let a small model stand in for a frontier one, holds for small changes and fails for large ones. What helps is the slicing. On the large private changes it took the local coder from 0 of 29 attempts to about half, a clear effect. On 12 public kubectl changes it took the local coder from 7 to 9 right, which is too few stories to be sure. The deterministic tools added at most one more story on either set (kubectl 10 of 12, large 6 of 10, against 9 and 5 for slicing alone), well inside chance, while costing 1.6 to 2.7 times the time.

### Background

- **Question.** Can a small open-weight model, run on our own machine, deliver bounded changes to a real codebase at close to frontier quality? A yes means lower cost, client data that never leaves the machine, and no dependence on one vendor.
- **System.** A written story goes through planning, a local coder in a sandbox, layered checks and a final review, and ends as a draft pull request. The coder is qwen3.6 35B with thinking off. The frontier comparator is Claude Sonnet 5.5 in Claude Code, with its own tools.
- **Measurement.** Already-merged changes are rewound and the coder gets the story, never the fix. Hidden tests, which the coder never sees, grade the result. A change is right only if every hidden test passes. A pass of 99% counts as wrong. Clean adds the visible checks, a test written, no placeholder code and nothing changed outside the plan.
- **Three sizes of change.** Small: ten private Go changes, three attempts each. Medium: 28 changes to kubectl, a public Apache-2.0 project, 150 to 700 lines each, the first numbers anyone can rerun. Large: ten private changes of 250 to 600 lines across several packages.

### What we found

| Setup | Small (private) | Medium (kubectl, public) | Large (private) |
| --- | --- | --- | --- |
| Claude Sonnet 5.5, own tools | 24 of 24 sound attempts | 26 of 28 | 29 of 30 |
| Local coder, loop on, unsliced | 19 of 24 sound attempts | 16 of 28 (23 of 28 within two tries) | 0 of 29 |
| Local coder, no checks | 15 of 24 | not run | not run |
| Local, slices planned by Sonnet | not run | 9 of 12 first-try misses | 5 of 10, then 4 of 8 |
| Local, slices planned by the local model | not run | not run | 0 of 9 |
| Local, Sonnet slices plus an acceptance test | not run | not run | 4 of 6 stories that have a fair test |
| Local, Sonnet slices plus requirement tags and final check only | not run | 10 of 12 first-try misses | not run |
| Local, Sonnet slices plus all deterministic tools | not run | 10 of 12 first-try misses | 6 of 10 |

The small column counts the eight soundly graded stories out of ten, three attempts each. Two stories had faulty hidden tests and are left out.

- **The gap opens with size.** The local coder is right on about four in five small changes, 57% of kubectl changes on one attempt (82% within two tries) and none of the large ones. Sonnet stays at 93% or above on all three. The local coder got no story that Sonnet missed on one attempt.
- **The loop helps the weaker model.** Without checks the local coder dropped from 19 to 15 right and from 19 to 8 clean. Sonnet was unchanged on small changes. That fits the hypothesis, though 4 attempts is close to chance variation.
- **Splitting the work helps, but only with a good plan.** Sonnet's plans took the local coder from 0 of 29 to about half. Plans from the local model gave 0 of 9, and a mechanical file-by-file split gave 0 of 2. A plan cost about $0.69 a story at list price. Planning is where a frontier model is still needed.
- **A fair acceptance test helps finish near-right work.** With one, the local coder got 4 of 6 right against 6 of 11 attempts without. One attempt per story is a promising signal and not a result.
- **Slicing does most of the work; the tools add little.** On the 12 kubectl changes the local coder missed on its first try, an unsliced repeat got 7 right, Sonnet's slices alone 9, slices plus only the tagged-test check and final check 10, and slices plus every tool 10 (Sonnet alone: 10). The two tool arms differ from plain slicing by one story. On the ten large private changes, slices plus tools got 6 right against 5 for slices alone on its first pass. Neither difference is statistically solid (Fisher exact, two-sided: kubectl 10 against 9 of 12, p = 1.0; large 6 against 5 of 10, p = 1.0). Even the kubectl step from 7 to 9 has p of about 0.67. The tools do raise the share of changes that pass every check (clean 8 to 9 of 12 against 6), partly by construction because they force a test to be written, and they cost 1.6 to 2.7 times the time.
- **A longer final check helps a little.** Rerunning the three near-miss large changes with four rounds of up to 200 turns (default two of 100) got one right and moved the other two from 86% and 95% to 98% and 97%. One fresh attempt each, so some of that is variation.
- **Several additions did nothing:** repository context and similar past changes, sending bug findings back to the coder, and a hosted model as fixer (one extra correct attempt in 30).

### What this does not show

- Every best result relies on a frontier model for planning or testing, so the "open and local only" claim is not yet shown.
- The private results come from one repository. kubectl is public and the models may have seen older versions of it; the 2026 changes post-date most training data.
- The kubectl briefs were written by a model that could see the hidden tests, so they are precise and absolute scores are probably higher than on real tasks. Comparisons between setups are unaffected.
- Samples are small: 28 stories give an interval of about 38% to 74% around the local 57%. Stories were checked for unfair grading only after Sonnet failed them, which favours Sonnet.

### What is running and next

Nothing is running. The queued arms are finished. Next, in the order the evidence points: choose among several attempts per slice (best-of-N), with tests as the filter and ranker, since the literature puts 8 to 17 points there and our misses are rules the coder nearly gets right; harden the tests first (run the full relevant tests, audit a random sample of stories); then, one swap at a time, the acceptance-test writer from Sonnet to a hosted open model and to the local model, and last the planner. Each swap gives a number for what that piece costs. The paper's claim stands or falls on how much of the gain survives.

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

Two repositories were checked. wireguard-go (MIT) gave only 3 usable stories from 20 candidates, because many of its changes are refactors or speed-ups that no test tells apart, and older ones no longer link on current Go. The standalone kubectl mirror (Apache 2.0) has 96 changes since 2021 that add code and tests at 150 to 700 lines, 38 of them from 2025 to 2026. The 2026 changes are newer than most models' training data, which limits the contamination that a well-known public repository otherwise carries.

### First reproducible numbers: kubectl

The suite is 28 changes to the standalone kubectl mirror (Apache 2.0), 150 to 700 Go lines each, taken from 2025 to 2026 commits. The suite check requires that the real change passes every hidden test and the untouched code fails them. Of 30 candidates two were dropped after that check: one change does not build against its own module file, and one has a test that fails on the real change.

Briefs were written by Sonnet from the commit message, the source change and the hidden tests, and a fairness check loops until every name the tests use is stated in the brief. That makes them more precise than our private briefs, so absolute scores are probably higher than on real, vaguer tasks; comparisons between arms are unaffected. Stories, commit hashes and briefs are in `kubectl/stories.json`.

| Arm | Right (of 28) | Clean | Mean hidden-test pass | Mean minutes |
| --- | --- | --- | --- | --- |
| Claude Sonnet 5.5 in Claude Code, its own tools | 26 | 21 | 99% | 1.6 |
| Local coder (qwen3.6 35B), loop on, unsliced | 16 | 11 | 70% | 10.8 |

One attempt per story. The local coder got no story that Sonnet missed. Of its 12 misses, 5 scored 0% of hidden tests and 7 scored 50% to 92%, and 10 of the 12 stopped at the 120-turn cap. With 28 stories the local rate of 57% has a 95% interval of about 38% to 74%.

**Control and slicing.** Stories picked because they failed once improve on a rerun partly by chance, so an unsliced repeat of the 12 first-try misses is the control. It got 7 of 12 right, so within two tries the local coder is right on 23 of 28 (82%) against Sonnet's 26 (93%). On medium changes the local coder is mostly inconsistent, not unable.

**Sonnet slices, with and without the deterministic tools** (see "Where deterministic tools fit") on the same 12:

| Arm (the same 12 stories) | Right | Clean | Mean hidden tests passed | Mean minutes |
| --- | --- | --- | --- | --- |
| Local coder, unsliced, second try | 7 | 6 | 69% | 8 |
| Local coder, Sonnet slices, plain | 9 | 6 | 95% | 35 |
| Local coder, Sonnet slices plus tagged tests and the final check only | 10 | 9 | 96% | 55 |
| Local coder, Sonnet slices plus all the tools | 10 | 8 | 96% | 95 |
| Sonnet 5.5 alone | 10 | 8 | 97% | 2 |

- **Slicing points the same way as on the large changes, but 12 stories cannot confirm it.** It takes the local coder from 7 to 9 of 12 (p about 0.67). The tools arms add one story (k-3cb662b) over plain slicing, and the two tool arms differ on no story. That is well inside chance: 10 against 9 gives p = 1.0. The clear evidence for slicing is the large private changes.
- **Level with Sonnet.** The two stories every sliced arm misses (k-32845fc and k-6f08f37) are the two Sonnet misses as well.
- **The tagged-test check is the useful part, and it is cheap.** Tags only did as well as all the tools in 58% of the time. Coverage and mutation added time and no stories. The clean count rises from 6 to 8 or 9 largely because the tag check forces a test to be written, which "clean" requires, so that gain is partly by construction.
- **Against the unsliced second try** the all-tools arm gained three stories (k-c236e6d, k-496606b, k-a324dea) and lost none. Plain slicing gained the same three and lost one (k-3cb662b, at 83% of hidden tests).
- **Two first attempts of the all-tools arm were discarded, and the choice matters.** k-c9b8fdf first ran while the machine slept for about eight hours, and its slices ended on wall-clock limits after two to seven turns. k-c236e6d first ended with the model unavailable during a stretch when the machine was awake; the cause is unknown (nearly full swap is the guess). Both were rerun after the harness was changed so that time limits ignore sleep, and the reruns are what is counted. With the first attempts counted the all-tools arm would be 8 of 12.
- **Not a solid result either way:** one attempt per story on 12 stories chosen because they failed once.

Per-story rows for every arm, including the two discarded first attempts, are in `kubectl/results.csv`. The slice plans (`kubectl/slices/`) and requirement ledgers (`kubectl/ledgers/`) for the 12 stories are included, because they derive from public code.

To rebuild the suite, clone the kubectl mirror, then run `harness/evals/replay/make-suite.mjs` on `kubectl/stories.json`. Contamination caveat: kubectl is public and models have seen older versions of it; the 2026 commits are newer than most training data.

## Where deterministic tools fit

We broke the job of solving a software problem into stages and asked, for each, whether a tool can do it exactly or a 30B model is enough. The pattern is that the model proposes and tools hold what it forgets over a long change.

| Stage | 30B model | Deterministic tool |
| --- | --- | --- |
| 1. Read the story into rules | Fair | **Requirement ledger**: one line per stated rule, each with the phrase that states it |
| 2. Find the code | Poor alone, good on a short list | Text search, import graph and files that changed together before |
| 3. Plan and slice | Weak (0 of 9) | **Kept as the frontier plan for now**; a tool-built skeleton is tried later |
| 4. Contract and test | Weak without a reference | Stubs that compile; a test must fail on the old code |
| 5. Implement a slice | Good when small | Compile on every edit, auto-format, mechanical refactors by tool |
| 6. Check it is done | Poor judge | **Tagged tests per rule, coverage of added lines, mutation check**, existing tests after each slice |
| 7. Fix a failure | Good | Trimmed failure-first output, bisect across slices |
| 8. Choose among attempts | Poor judge | Rank by tests and coverage, model only breaks ties |

**Retrospective on saved attempts.** Before building anything we checked 8 near-miss attempts (Sonnet's slices, 93% to 99% of hidden tests) for what the requirement ledger would have caught. A model classified each of their 18 failing hidden tests once. In 17 of 18 the rule is stated in the story (15 clearly, 2 partly). In 0 of 18 did the coder's own tests fully assert it: 12 not at all and 6 partly. Every one of the 8 attempts had at least one stated rule with no full test. So the near misses were mostly omissions the coder never wrote a test for. Caveats: a single unaudited classification, 8 attempts, and a tagged test does not guarantee a correct implementation.

**Tools built** (in `harness/evals/local-coder/lib/deterministic-tools.mjs` and `write-ledger.mjs`, behind the `--tools` flag, Go first):

- **Requirement ledger.** A frontier model reads the story and the plan once and lists the rules, each with a quote copied from the story and the slice that owns it. Code refuses a quote that is not in the story.
- **Tagged tests.** Every rule a slice owns needs a test marked `// covers R3`.
- **Coverage and mutation.** The lines a slice added must be run by a test, and a mutation check flips a condition on an added line and reports those that still pass the new tests. On nine saved attempts these two also fired on right answers, so they are completeness aids and not discriminators; only the tag check is expected to separate near misses from right answers.
- **Final check.** After the last slice the whole change is checked, with up to two rounds of fixes sent back to the same conversation.
- **Broken slice.** A slice that ends out of turns on a broken build is thrown away and redone once, smaller.
- **Sleep-proof limits.** Time limits use a clock that stops while the machine sleeps, and a request cut by sleep is retried and not counted as a failure.

**Results on the ten large private changes** (one attempt each, Sonnet plans the slices; per-story rows in `results/per-story.csv`):

| Arm | Right | Clean | Mean hidden tests passed |
| --- | --- | --- | --- |
| Local, unsliced | 0 of 29 attempts | | |
| Local, Sonnet slices, plain | 5 of 10, then 4 of 8 | | |
| **Local, Sonnet slices plus all the tools** | **6 of 10** | 5 | 96% |
| Sonnet 5.5 alone | 29 of 30 attempts | 17 | |

- **Six right, four near misses.** The four misses (H01, H06, H08, H09) scored 86% to 95% of hidden tests, one of them (H08) after running out of time on its last slice. The same changes were near misses without the tools.
- **Not better than slicing alone, within chance.** 6 against 5 is one story on one attempt each.
- **The final check cannot rescue a story that has not settled.** On the near misses most slices used all 80 turns, so the final check inherited far more than two rounds could fix (for H06, 9 problems found and 4 left).
- **Longer final check.** Rerunning H01, H06 and H09 with four rounds of up to 200 turns got H06 right (95% to 100%) and moved H09 from 86% to 98% and H01 from 95% to 97% (369 minutes against 184). One fresh attempt each, so part of any change is variation between attempts.

Each piece has a unit test on a small Go fixture (`harness/test/local-coder-eval-tools.test.mjs`). The frontier plan is kept for stage 3; fixing local planning comes after the rest works.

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
- The tools add about one story on kubectl (10 against 9 of 12) and one on the large changes (6 against 5 of 10): inside chance. The 12 kubectl stories were chosen because the local coder failed them once.
- Two kubectl first attempts were discarded for machine sleep or an unavailable model and rerun; counting the first attempts the tools arm is 8 of 12.
- The retrospective classification of failing tests was made once, by a model, on 8 attempts.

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

**Status, 2 January.** Slicing with Sonnet's plans is the lever that works (kubectl 7 to 9 of 12; large changes 0 of 29 to about half). The deterministic tools add about one story and cost up to 2.7 times the time, with the tagged-test check giving most of what they give. A longer final check helped a little. No local-only result is shown yet: the best arms all rely on a frontier planner. Next: best-of-N per slice with the tests as filter and ranker, hardening the tests, then the swaps of test writer and planner.

## Appendix A. Literature survey (28 December)

Six parallel searches covered verifiers and test-time scaling, test generation and benchmark validity, decomposition and planning, training of small agents, context and memory, and direct evidence on the thesis. Figures come from the survey notes. Several full papers could not be read, so items marked snippet only or unverified rest on abstracts or search summaries, and vendor-reported scores are treated with suspicion. Some 2026 arXiv identifiers were seen only in search results.

### A.1 Where the literature agrees with us

- **Checks help a weak model more than a strong one.** Execution-grounded feedback adds little for strong bases: TEX, on Claude Sonnet 4, gained about 2 points over three rounds (57.8% to 59.8%). Our loop result has the same shape: 19 against 15 right for the local coder, no change for Sonnet on small changes.
- **A strong planner lifts a weak executor, and a weak planner does not.** Qwen2.5-Coder-32B went from 20.3% to 25.3% on SWE-bench Lite with a strong model’s plan, and GPT-4o-mini from 15.3% to 29.3% ([Strong-Weak Collaboration](https://arxiv.org/abs/2505.20182)). In another study a weak manager with a weak worker scored 42%, below the weak agent alone at 44% ([ManagerWorker](https://arxiv.org/abs/2603.26458)). That matches our 0 of 29 against about half with Sonnet’s plans, and 0 of 9 with the local model’s plans. None of these studies show a jump as large as ours, or test large changes.
- **Size is the cliff.** On a feature-building benchmark, resolve rates are highest for patches of 1 to 30 lines and near zero above 50 lines or five files, and 73.6% of failures are regressions, meaning the change broke something that worked. On SWE-bench Pro, open models approach 0% beyond ten files (Kimi K2 27.7%, gpt-oss-120b 16.2%, Qwen3-32B 3.4% under a 50-turn cap). A 30B model tuned for the standard benchmark fell from 61.7% on Verified to 36.8% on Pro.
- **Repository context does nothing.** An ICLR 2026 study ([Gloaguen et al.](https://arxiv.org/abs/2602.11988)) found AGENTS.md-style files do not generally improve resolve rate and add over 20% inference cost. Retrieved memory can hurt: oracle summaries gave +8.1 points, but the agent retrieving them itself gave −4.0, with the right past task found 18% of the time ([SWE-ContextBench](https://arxiv.org/abs/2602.08316)). Our 16 of 21 both ways fits.
- **Failures are mostly about consistency.** Qwen3-Coder-30B-A3B goes from 33.2% at one attempt to 67.4% at 100 on the standard benchmark (model-card figure, may be partly memorised fixes). The weak point is choosing the right attempt.

### A.2 What the literature does not support

- **Parity with a current frontier model.** No source shows a 30 to 35B model matching one on fresh or private code. Parity claims compare with older frontier baselines: heavy test-time scaling puts 32B models at 58 to 60% on Verified, near Claude 3.7 Sonnet’s 62.3%.
- **Sending review findings back as a main lever,** about +2 points against about +11 for planning.
- **No-repeat instructions and loop guards.** In a study of 15 small models, 27% of failures were exact repeated calls. Guards and “do not repeat” instructions gave no gain; hiding the failed call cut loops from 22.6% to 14.9% ([arXiv 2612.08648](https://arxiv.org/abs/2612.08648)).

### A.3 Threats to our own evaluation

| Threat | Evidence | What it means for us |
| --- | --- | --- |
| “All hidden tests pass” is weaker than it sounds | 29.6% of plausible patches behave differently from the real fix and 28.6% of those were confirmed wrong; 7.8% pass while failing the developer’s full suite ([PatchDiff](https://arxiv.org/abs/2503.15223)) | Some of our “right” results may be wrong. We have not checked. |
| We audited only after Sonnet failed | OpenAI found 59.4% of 138 hard problems flawed (a sample selected as hard for one model) | Audit a random sample plus stories the local model passed. No paper measures this bias. |
| Contamination | File-path guessing from the issue text alone reaches up to 76% on Verified against under 53% on outside repositories ([arXiv 2506.12286](https://arxiv.org/abs/2506.12286)); one agent fell from 43.2% to 19.25% on fresh tasks ([SWE-bench-Live](https://arxiv.org/abs/2505.23419)) | Lean on the 2026 kubectl commits and say so. |
| Small samples | 28 stories give about 38% to 74% around 57% | Only 0 of 29 against about half clearly survives. |
| Generated tests reject right answers | Test filters wrongly reject roughly 30 to 70% of correct patches ([Otter](https://arxiv.org/abs/2502.05368), recall 30 to 73%); no paper reports a direct false-reject rate | Use our acceptance test to rank retries, never to block a change. |

### A.4 Changes ranked by evidence

| # | Change | Evidence and expected size | Needs training? |
| --- | --- | --- | --- |
| 1 | Fix measurement first: run local passes against the full relevant tests, audit a random sample, repeat runs | [PatchDiff](https://arxiv.org/abs/2503.15223) 7.8%, UTBoost. Without this no later gain is trustworthy | No |
| 2 | Best-of-N with a hybrid verifier, 8 to 16 attempts per slice, tests as filter and a model judge as ranker | A 32B agent gains 8 to 17 points (R2E-Gym 34.4% to 51.0% at 26 attempts; DeepSWE 42.2% to 59.0% at 16). Selected trails the oracle by about 13 points. Those verifiers were trained; the effect for a prompt-only local setup is unmeasured | No |
| 3 | Per-slice regression gate and a “must not change” list in every frontier plan | 73.6% of feature failures are regressions, and most of our near misses broke an existing rule. Effect unmeasured | No |
| 4 | Acceptance test per slice, validated against the real change, used to rank retries | No published strong-tester, weak-coder result, so our 4 of 6 has no comparison | No |
| 5 | Check each tool call before it runs (arguments valid, files exist, diff applies) | Indirect evidence only | No |
| 6 | Token cap and escalation after repeated failures | Failed runs use about twice the tokens of passing ones | No |
| 7 | Hide old tool output after 10 turns instead of summarising | Halves cost at a similar solve rate in SWE-agent ([arXiv 2508.21433](https://arxiv.org/abs/2508.21433)) | No |
| 8 | Try other checkpoints (GLM-4.7-Flash, Devstral Small 2, Qwen3-Coder-30B-A3B) | Vendor numbers of 59 to 68% on Verified are unverified and likely inflated | No |
| 9 | Fine-tune on merged history, later | Largest published small-model gains, but same-repository benefit is untested and generalisation to Pro and Live is poor | Yes |

**Not worth doing, per the literature:** repository overview files beyond rules the code does not show; automatically retrieved past changes or whole trajectories; summarising context with a model; no-repeat instructions; local-model plans; reading public leaderboard scores as a forecast.

### A.5 What the literature does not answer

No same-scaffold table of 7 to 35B open models against a current frontier model on Pro or Live. No Apple-silicon, MLX or llama.cpp results on repository tasks, and at 4-bit one study saw about 2.5 times more out-of-list tool calls. No comparison of slicing by behaviour, by file or by dependency. No measured false-reject rate for generated tests against the real change. The paper most relevant to scaffolds on local models (Pairing Matters, [arXiv 2610.32131](https://arxiv.org/abs/2610.32131)) could not be read.

**Conclusion.** The shortfall is less that the model does not know the repository and more that nothing reliably tells us when a slice is right. Frontier planning bounds the problem and checks catch what the model notices, but picking among many local attempts is where measured no-training gains of 8 to 17 points sit, and that choice is only as good as the tests. Hardening our tests is therefore a precondition for trusting anything else.
