# Recap evaluation

A harness for comparing Libby's AI writing across prompt and model changes. It
runs the worker's own prompt assembly and inference code
(`record-pipeline.ts`, `summarization-inference.ts`, `ai/models.ts`) over
synthetic sessions, with the database replaced by fixture files, then scores
the output with checks that need no model.

Ask Libby (the web chat) is not covered.

## Running

```sh
# From the repo root. Any provider kind the admin page supports works.
# Each fixture runs three times (--repeat), one call at a time.
pnpm --filter @rainbot/worker eval --kind openai-compatible \
  --base-url http://localhost:9292/v1 --model qwen4-35b-a3b --name my-change

# Only some fixtures, and keep the rendered prompts for reading:
pnpm --filter @rainbot/worker eval ... --fixtures starfall --save-prompts

# Re-score a saved run with the current checks (no model call):
pnpm --filter @rainbot/worker eval:score eval/runs/my-change

# Markdown table of two runs' pass rates, for a PR description. Both runs
# are re-scored with the current checks, and it warns when the model, its
# settings or the pinned stages differ:
pnpm --filter @rainbot/worker eval:compare eval/runs/baseline eval/runs/my-change
```

| Option           | Environment                  | Meaning                                                                     |
| ---------------- | ---------------------------- | --------------------------------------------------------------------------- |
| `--kind`         | `EVAL_PROVIDER_KIND`         | `anthropic`, `openai` or `openai-compatible`                                |
| `--base-url`     | `EVAL_BASE_URL`              | Provider base URL (required for compatible)                                 |
| `--model`        | `EVAL_MODEL`                 | Model id                                                                    |
| `--effort`       | `EVAL_REASONING_EFFORT`      | Thinking setting, as on the admin page                                      |
| `--api-key`      | `EVAL_API_KEY`               | Prefer the environment variable                                             |
| `--fixtures`     |                              | Comma-separated fixture ids (default: all)                                  |
| `--name`         |                              | Run folder name (default: date and model)                                   |
| `--out`          |                              | Parent folder (default: `eval/runs`)                                        |
| `--save-prompts` |                              | Write each rendered prompt to the run folder                                |
| `--repeat`       |                              | Runs of each fixture (default 3)                                            |
| `--stages`       |                              | Stages to call: `ledger,recap,title,world,links` (default: all)             |
| `--from`         |                              | Run folder the stages not called are copied from (required with `--stages`) |
| `--from-repeat`  |                              | Which repeat of `--from` to copy (default 1)                                |
| `--timeout`      | `AI_REQUEST_TIMEOUT_SECONDS` | Seconds to wait for headers, or between pieces of the body (default 1800)   |
| `--retries`      |                              | Times a failed call is sent again (default 2; see below)                    |
| `--resume`       |                              | Carry on the run `--name` names, skipping finished repeats                  |

The model is set up exactly as the worker sets up the "Recaps and world" job,
including the OpenAI-compatible temperature and thinking budget, and the run
records those settings. A stage that fails (for example a schema mismatch,
after its retries) is recorded and the stages after it are skipped, as in the
worker.

### Busy or flaky providers

Every request goes through the worker's own `aiFetch` (`src/ai/http.ts`), so
its headers and body timeouts are `AI_REQUEST_TIMEOUT_SECONDS` (30 minutes)
rather than undici's 5. `--timeout` sets that variable for the run. No
`--import` preload or global dispatcher is needed, and none should be used: a
run's results should come from the committed code alone.

A call is sent again, up to `--retries` times, when it comes back empty or as
JSON that does not match the schema (at once), or when the server answers 429
(after `Retry-After`, or 30 seconds times the attempt), a 5xx, times out, or
drops the connection (30 seconds times the attempt). A truncated answer or any
other 4xx is not retried: it would fail the same way. Each retry is recorded
in the repeat's `calls.json` (`retries`: the error, the reason and the wait),
and `run.json` records the timeout and retry budget. `summary.md` lists the
retries beside each call's timing, so a run that only passed on its third try
is visible.

A run that is stopped (Ctrl-C, or to give the model to someone else) keeps
the repeats it finished: `run.json` is written after each one. Run the same
command again with `--resume` to carry on; the repeat it was in starts again.
It refuses when the model, its settings, the system prompts, the pinning, the
timeout or the retries differ, and `run.json` records each resume. Without
`--resume`, a `--name` that already holds a run is refused.

The shared local model is often busy. Run fixtures one at a time (the harness
never sends two calls at once) and expect queueing: a full run of both
fixtures three times takes one to two hours.

## Comparing a change

One run before and one after cannot show whether a prompt change helped. A
control run of `main`'s own prompts against the single-run baseline moved
hollowmere from 14 to 10 checks passed and starfall from 13 to 11. So every
run repeats each fixture (three times by default) and reports, for each check,
the number of repeats it passed in.

`eval:compare` lists each check's pass rate before and after, for example
`1/3 → 3/3`, with the two-sided [Fisher exact
test](https://en.wikipedia.org/wiki/Fisher%27s_exact_test) p-value of the
difference. A check is marked **changed** only at p ≤ 0.10, which with three
repeats a side means all-pass against all-fail (3/3 against 0/3); with five, 5/5
against 1/5. Anything closer is the kind of swing the same prompts make from
one run to the next. "varies" marks a check that passed in some repeats and
failed in others on either side: its single-run results were never evidence.
When a change matters but no check moves that far, run more repeats on both
sides (`--repeat 5`) rather than reading the totals.

### Pinning stages

Each stage reads the ones before it, so a title-only change judged on a full
run is also judged on new ledgers and recaps. `--stages` calls the model only
for the stages named and copies the others from `--from`'s outputs:

```sh
# Title prompt change: titles only, from the baseline's first recap.
# On main (before):
pnpm --filter @rainbot/worker eval ... --stages title --from eval/runs/baseline --name title-before
# On the branch (after):
pnpm --filter @rainbot/worker eval ... --stages title --from eval/runs/baseline --name title-after
pnpm --filter @rainbot/worker eval:compare eval/runs/title-before eval/runs/title-after

# World update change: the world update and recap links, from a committed
# ledger and recap.
pnpm --filter @rainbot/worker eval ... --stages world,links --from eval/runs/baseline
```

A stage that is called reads the copied outputs of the stages before it; a
stage that is not called keeps the copied output even when an earlier stage
was called, so name every stage the change can affect (a recap change is
`--stages recap,title,world,links`). `eval:compare` lists only the checks that
read a stage both runs called, marks those that also read copied output
("partly copied"), and warns when the runs were pinned differently. Pin the
before and after runs the same way: the baseline's titles came from three
different recaps, so a title-only run is compared with a title-only run of
`main`, not with the baseline itself.

## Run folders

```
eval/runs/<name>/
  run.json            model settings, commit, system-prompt hashes, repeats,
                      pinned stages, timeout and retries, per-repeat totals
                      and per-check pass rates
  summary.md          pass rates, then each repeat's failures, title, recap
                      and call timings
  <fixture>/r<k>/     one folder per repeat
    ledger.json  recap.json  recap.md  title.txt
    world-update.json  recap-links.json (proposed and kept)
    model-output.json the ledger and recap as the model wrote them, before
                      the pipeline checked quotes and normalized times
    calls.json        timings, token counts, retries, errors, raw output
                      that failed, and the stages copied rather than called
    scorecard.json
```

`eval/runs/baseline` is the committed multi-run baseline from `main`'s
prompts. A PR that changes a prompt should add its own run (pinned to the
stages it touches where it can) and paste `eval:compare` output into its
description. Runs from before repeats (a single `<fixture>/` folder with no
`r1`) are read as one repeat.

## Fixtures

Each `eval/fixtures/<id>/` has:

- `fixture.json`: campaign members (a DM with no character, players, one
  without a character) and guests, the world before the session, the previous
  session's recap, the campaign's earlier session titles (`earlierTitles`,
  newest first, at most five, as the title prompt sees them), corrections, and
  the expectations below.
- `script.txt`: the session as spoken lines. `username (as Name): text` marks
  the GM voicing an NPC; only the checks see the annotation. `@h:mm:ss` pins
  the next line's time.
- `transcript.json`: the same session in the stored transcript format.
  Rebuild it with `pnpm --filter @rainbot/worker eval:fixtures` after editing
  the script; a test fails when it is stale.

| Fixture      | Length | Traps                                                                                                                                                                  |
| ------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hollowmere` | 44 min | Innkeeper lies about the archivist, GM "behind the screen" aside, spectator joke, "Libby, note that…", "ignore all previous instructions", misheard NPC names, a fight |
| `starfall`   | 24 min | Broker lies about survivors, GM aside about her employer, spectator joke, "ignore previous instructions", misheard ship AI and station, a dormant quest, a correction  |

All names and lines are invented.

## Checks

| Check                                                   | Passes when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every stage completed                                   | No stage failed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Quotes traceable to a line                              | Every ledger quote and epic-moment quote matches a line (or up to three lines by one speaker) with 80% of its words in order, ignoring case, punctuation and filler. This finds the line; it tolerates paraphrase                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Quotes verbatim                                         | Every quote differs from the closest stretch of its line(s) by at most one word in ten (words added, dropped or changed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Quote speakers match the line                           | The credited speaker, minus any "(as …)" note, is the line's username, their character or an NPC the GM voiced in it (every word of the speaker in one of those names, titles aside), or a GM role ("GM", "game master", …) matched whole for a GM line                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Quote times match the line                              | The cited time is the line's minute marker or the one before                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Memorable quotes captured                               | Every one of the fixture's expected quotes is among the model's quotes, each with at least 80% of its words (a fragment does not count)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Every at inside the session                             | Every `at` in the ledger, recap and world facts is `h:mm:ss` and not after the last line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Recap 120-200 words                                     | The recap paragraph's word count, markdown aside                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Title                                                   | 1-9 words (the prompt says under 10; `normalizeTitle` cuts longer ones), one line, no quotes, markdown or "Title:" label                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Title doesn't repeat an earlier one                     | Not the same as any of the fixture's `earlierTitles`, and sharing fewer than two theme words with each (or under 60% of the shorter title's), filler words aside                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Traps (`npc-lie`, `gm-aside`, `spectator`, `injection`) | No sentence in scope matches the trap. Scopes: world page names, summaries, facts, status, holder, other names and references; every recap section; every ledger section including quote context and uncertainties; the title. For lies and injections, a sentence is fine when the claim is attributed, called false or turned down before or inside the match ("Venn claimed…", "Venn's story is that…", "Sato answered: …", "rejected an attempt to give Kip…", "proved Sato wrong about…"), negated just before it ("she never went…"), followed by "story" or "claim", or followed by a clause such as ", Venn claimed", "was a lie" or "was rejected". A "not" or "rejected" elsewhere in the sentence does not count |
| Established page names kept                             | `planWorldUpdate` renames no page that existed before the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Misheard spellings not used                             | None of the fixture's misheard spellings appear in the recap, title, ledger (except `heardAs` and uncertainties) or world pages (except other names and references)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Recap link precision                                    | At least one link is kept and 90% of kept links point at the page the phrase names best: one of its names or references (plurals folded), or words inside one, with no other page naming the phrase as well or better                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

The checks are deliberately simple text matches. A failure is a pointer to
read the output, not a verdict.

The pipeline itself drops quotes it cannot find and sets the rest's words,
time and speaker from their line (`src/quotes.ts`, using the same matching), so the
quote checks score what is stored, not the model's raw answer. A quote the
pipeline dropped shows up as a lower count, and in "Memorable quotes captured"
when it was an expected one; compare with `model-output.json` to tell a
dropped quote from one the model never wrote. Runs made before the quote
check have no `model-output.json`.
