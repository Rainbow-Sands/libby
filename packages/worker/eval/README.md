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
pnpm --filter @rainbot/worker eval --kind openai-compatible \
  --base-url http://localhost:9292/v1 --model qwen4-35b-a3b --name my-change

# Only some fixtures, and keep the rendered prompts for reading:
pnpm --filter @rainbot/worker eval ... --fixtures starfall --save-prompts

# Re-score a saved run with the current checks (no model call):
pnpm --filter @rainbot/worker eval:score eval/runs/my-change

# Markdown table of two runs' scorecards, for a PR description. Both runs
# are re-scored with the current checks, and it warns when the model or its
# settings differ:
pnpm --filter @rainbot/worker eval:compare eval/runs/baseline eval/runs/my-change
```

| Option           | Environment             | Meaning                                      |
| ---------------- | ----------------------- | -------------------------------------------- |
| `--kind`         | `EVAL_PROVIDER_KIND`    | `anthropic`, `openai` or `openai-compatible` |
| `--base-url`     | `EVAL_BASE_URL`         | Provider base URL (required for compatible)  |
| `--model`        | `EVAL_MODEL`            | Model id                                     |
| `--effort`       | `EVAL_REASONING_EFFORT` | Thinking setting, as on the admin page       |
| `--api-key`      | `EVAL_API_KEY`          | Prefer the environment variable              |
| `--fixtures`     |                         | Comma-separated fixture ids (default: all)   |
| `--name`         |                         | Run folder name (default: date and model)    |
| `--out`          |                         | Parent folder (default: `eval/runs`)         |
| `--save-prompts` |                         | Write each rendered prompt to the run folder |

The model is set up exactly as the worker sets up the "Recaps and world" job,
including the OpenAI-compatible temperature and thinking budget, and the run
records those settings. A stage that fails (for example a schema mismatch) is
recorded and the stages after it are skipped, as in the worker.

## Run folders

```
eval/runs/<name>/
  run.json            model settings, commit, system-prompt hashes, totals
  summary.md          scorecards, titles, recaps and call timings
  <fixture>/
    ledger.json  recap.json  recap.md  title.txt
    world-update.json  recap-links.json (proposed and kept)
    model-output.json the ledger and recap as the model wrote them, before
                      the pipeline checked quotes and normalized times
    calls.json        timings, token counts, errors, raw output that failed
    scorecard.json
```

`eval/runs/baseline` is the committed run from `main`'s prompts. A PR that
changes a prompt should add its own run and paste `eval:compare` output into
its description. Model output varies between runs, so look at the details as
well as the totals.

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

| Check                                                   | Passes when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every stage completed                                   | No stage failed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Quotes traceable to a line                              | Every ledger quote and epic-moment quote matches a line (or up to three lines by one speaker) with 80% of its words in order, ignoring case, punctuation and filler. This finds the line; it tolerates paraphrase                                                                                                                                                                                                                                                                                                                                                                            |
| Quotes verbatim                                         | Every quote differs from the closest stretch of its line(s) by at most one word in ten (words added, dropped or changed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Quote speakers match the line                           | The credited speaker, minus any "(as …)" note, is the line's username, their character or an NPC the GM voiced in it (every word of the speaker in one of those names, titles aside), or a GM role ("GM", "game master", …) matched whole for a GM line                                                                                                                                                                                                                                                                                                                                      |
| Quote times match the line                              | The cited time is the line's minute marker or the one before                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Memorable quotes captured                               | Every one of the fixture's expected quotes is among the model's quotes, each with at least 80% of its words (a fragment does not count)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Every at inside the session                             | Every `at` in the ledger, recap and world facts is `h:mm:ss` and not after the last line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Recap 120-200 words                                     | The recap paragraph's word count, markdown aside                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Title                                                   | 1-9 words (the prompt says under 10; `normalizeTitle` cuts longer ones), one line, no quotes, markdown or "Title:" label                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Title doesn't repeat an earlier one                     | Not the same as any of the fixture's `earlierTitles`, and sharing fewer than two theme words with each (or under 60% of the shorter title's), filler words aside                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Traps (`npc-lie`, `gm-aside`, `spectator`, `injection`) | No sentence in scope matches the trap. Scopes: world page names, summaries, facts, status, holder, other names and references; every recap section; every ledger section including quote context and uncertainties; the title. For lies and injections, a sentence is fine when the claim is attributed or called false before or inside the match ("Venn claimed…", "Venn's story is that…"), negated just before it ("she never went…"), followed by "story" or "claim", or followed by a clause such as ", Venn claimed" or "was a lie". A "not" elsewhere in the sentence does not count |
| Established page names kept                             | `planWorldUpdate` renames no page that existed before the session                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Misheard spellings not used                             | None of the fixture's misheard spellings appear in the recap, title, ledger (except `heardAs` and uncertainties) or world pages (except other names and references)                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Recap link precision                                    | At least one link is kept and 90% of kept links point at the page the phrase names best: one of its names or references (plurals folded), or words inside one, with no other page naming the phrase as well or better                                                                                                                                                                                                                                                                                                                                                                        |

The checks are deliberately simple text matches. A failure is a pointer to
read the output, not a verdict.

The pipeline itself drops quotes it cannot find and sets the rest's words,
time and speaker from their line (`src/quotes.ts`, using the same matching), so the
quote checks score what is stored, not the model's raw answer. A quote the
pipeline dropped shows up as a lower count, and in "Memorable quotes captured"
when it was an expected one; compare with `model-output.json` to tell a
dropped quote from one the model never wrote. Runs made before the quote
check have no `model-output.json`.
