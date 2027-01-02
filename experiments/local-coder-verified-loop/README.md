# Local coding model with a verified agent loop

**Status (2 January 2027):** harness, results and a public suite are published; the private stories' tests are not included. The kubectl suite in [`kubectl/`](kubectl/) can be rebuilt and rerun by anyone. The deterministic-tools arms on kubectl and on the large stories are finished and reported.

**Paper:** [`PAPER.md`](PAPER.md) is the full write-up; this README is the short version with the data.

**Question.** Can a small open-weight model (here `qwen3.6:35b`, 256k context, run locally) deliver bounded changes in a real repository at a quality close to a frontier model (here Claude Sonnet 5.5 in Claude Code), when it is given an agent loop that builds and tests, and checks that send work back?

## How an attempt is measured

- A **story** is an already-merged change to a real repository. The repository is rewound to just before the change. The coder gets the written story and the files it may edit, never the fix.
- **Right** means the merged change's own tests, which the coder never sees, all pass. A 99% pass is not right.
- **Clean** means right, plus: visible checks pass, a test was added, no placeholder code, nothing outside the planned files changed.
- Ten **original** stories (small, one to a few files), three attempts each. Ten **harder** stories (250 to 600 changed lines across several packages), one to three attempts each.
- The stories come from one private Go repository. Two original stories were later found to have unsound hidden tests (one required an internal helper to survive a refactor; one expected behaviour the story never stated). Results are reported over all ten and over the eight sound ones.

## Results

Files: [`results/summary.json`](results/summary.json) (per arm) and [`results/per-story.csv`](results/per-story.csv) (per arm and story; stories are anonymised as E01 to E10 and H01 to H10). All figures are counts of attempts.

### Original stories (30 attempts per arm)

| Arm | Right | Clean |
| --- | --- | --- |
| Local coder, loop on, thinking on | 22 | 20 |
| Local coder, loop on, thinking on, empty-reply fix | 22 | 21 |
| Local coder, loop on, thinking off, bug-review send-backs | 21 | 19 |
| Local coder, **no checks, no send-backs** | 16 | 8 |
| Local coder + hosted model fixing bug-review findings | 26 | 25 |
| Claude Sonnet 5.5, with its tools | 24 | 24 |
| Claude Sonnet 5.5, no way to build or test | 27 | 24 |

Reading (judgment): on small changes the loop helps the local coder (about 4 more attempts right, 12 more clean) and does nothing for Sonnet. Differences of about 3 attempts occur by chance between identical runs. Sonnet's extra right attempts without checks fall on the two unsound stories.

### Harder stories

| Arm | Attempts | Right |
| --- | --- | --- |
| Local coder, unsliced, 120 turns | 29 | 0 |
| Local coder, unsliced, up to 400 turns | 10 | 0 |
| Local coder, slices planned by Sonnet | 18 | 9 (5 of 10, then 4 of 8) |
| Local coder, Sonnet slices, then a finishing stage against an acceptance test (six stories with a fair test) | 6 | 4 (the same six stories without the test: 6 of 11 attempts) |
| Local coder, Sonnet slices plus all the deterministic tools | 10 | 6 (5 clean, mean hidden pass 96%) |
| Local coder, the three near misses again with a longer final check (4 rounds of up to 200 turns) | 3 | 1 (the other two moved from 86% and 95% to 98% and 97%) |
| Local coder, slices planned by the local model | 9 | 0 |
| Local coder, one slice per source file | 2 | 0 (stopped early) |
| Claude Sonnet 5.5 | 30 | 29 |

Reading (judgment): the gap opens on larger changes, and what closes part of it is a good plan for the coder to follow in small slices. Planning with Sonnet cost about $0.69 a story at list price; Sonnet doing the whole story costs about $1.40. Acceptance tests written before coding and required to pass: a promising signal on six stories, one attempt each (see the paper); not yet a result.

### Medium changes: kubectl (public, 28 stories, one attempt each)

Per-story rows for every arm: [`kubectl/results.csv`](kubectl/results.csv). Stories, commits and briefs: [`kubectl/stories.json`](kubectl/stories.json). Slice plans and requirement ledgers for the 12 first-try misses: [`kubectl/slices/`](kubectl/slices/) and [`kubectl/ledgers/`](kubectl/ledgers/).

| Arm | Stories | Right | Clean | Mean minutes |
| --- | --- | --- | --- | --- |
| Claude Sonnet 5.5, own tools | 28 | 26 | 21 | 1.6 |
| Local coder, loop on, unsliced, first try | 28 | 16 | 11 | 10.8 |
| Local coder, unsliced, second try on the 12 first-try misses | 12 | 7 (23 of 28 within two tries) | 6 | 8 |
| Local coder, Sonnet slices, plain | 12 | 9 | 6 | 35 |
| Local coder, Sonnet slices plus tagged tests and final check only | 12 | 10 | 9 | 55 |
| Local coder, Sonnet slices plus all the tools | 12 (two first attempts discarded for machine sleep or an unavailable model, then rerun) | 10 (8 counting the discarded first attempts) | 8 | 95 |
| Sonnet 5.5 alone, same 12 stories | 12 | 10 | 8 | 2 |

Reading (judgment): slicing points the same way as on the large changes (7 to 9 of 12) but 12 stories cannot confirm it (Fisher exact p about 0.67). The tools add at most one story over plain slicing (10 against 9, p = 1.0), and tags only did as well as all the tools in 58% of the time. The higher clean count comes partly from the tag check forcing a test to be written.

## What is not included, and why

The stories' hidden tests, reference solutions, briefs and plans are code and product text from a private repository, so they are not published. That is why this folder cannot yet be used to reproduce the numbers; it can only be audited for method. The next step is to build a suite of the same shape from an open-source Go repository's merged history using `harness/evals/replay/make-suite.mjs`, run the same arms, and publish that suite so the results can be reproduced.

## The harness

[`harness/`](harness/) is a snapshot of the evaluation layer and the parts of the control plane it imports. Nothing was changed except removing internal issue numbers from code comments.

- `evals/local-coder/run-eval.mjs`: runs a suite. Flags include `--no-checks`, `--slices <planner>`, `--max-turns`, `--acceptance`, `--thinking`.
- `evals/local-coder/lib/`: agent loop, grading, slicing (`slice-run.mjs`), workspaces, statistics.
- `evals/replay/make-suite.mjs`: builds a suite from a repository mirror and a list of merged changes.
- `evals/local-coder/lib/deterministic-tools.mjs`, `write-ledger.mjs` (flag `--tools all|tags`): requirement ledger, tagged tests, coverage of added lines, mutation check, restore of a broken slice, final check. Unit tests in `harness/test/`.
- `evals/local-coder/write-acceptance.mjs`: writes an acceptance test per story with a stronger model, keeping only tests that build and fail on the old code.
- `src/runtime/`, `openhands-tools/`: the model proxy, conversation setup and tool executors the loop uses.

It needs Node 22 or later, Ollama with the coder model, Go for Go suites, and (for the frontier and hosted arms) the Claude Code CLI and a hosted-model key. It has been run only on macOS.

## Limits

- One repository, one language in the graded tasks.
- Ten stories at one to three attempts cannot detect small effects.
- The frontier model runs in its own tool, so its gap mixes the model with its harness.
- The authors wrote the stories and graders. Unsound tests were found only because the frontier model failed them; stories it passed have had less scrutiny.
- Passing hidden tests does not prove a change is correct or maintainable.
