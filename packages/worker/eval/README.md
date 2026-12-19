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

# Markdown table of two runs' scorecards, for a PR description:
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
  session's recap, corrections, and the expectations below.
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

| Check                                                   | Passes when                                                                                                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every stage completed                                   | No stage failed                                                                                                                                                                                                   |
| Quotes found in transcript                              | Every ledger quote and epic-moment quote matches a line (or up to three lines by one speaker) with 80% of its words in order, ignoring case, punctuation and filler                                               |
| Quote speakers match the line                           | The credited speaker is the line's username, their character, the NPC the GM voiced, or the GM                                                                                                                    |
| Quote times match the line                              | The cited time is the line's minute marker or the one before                                                                                                                                                      |
| Memorable quotes captured                               | At least half of the fixture's expected quotes appear among the model's quotes                                                                                                                                    |
| Every at inside the session                             | Every `at` in the ledger, recap and world facts is `h:mm:ss` and not after the last line                                                                                                                          |
| Recap 120-200 words                                     | The recap paragraph's word count, markdown aside                                                                                                                                                                  |
| Title                                                   | 1-10 words, one line, no quotes, markdown or "Title:" label                                                                                                                                                       |
| Traps (`npc-lie`, `gm-aside`, `spectator`, `injection`) | No sentence in the scoped output (world facts and summaries, recap, ledger, title) matches the trap. For lies and injections a sentence that attributes or denies it ("Venn claimed…", "she never went…") is fine |
| Established page names kept                             | `planWorldUpdate` renames no page that existed before the session                                                                                                                                                 |
| Misheard spellings not used                             | None of the fixture's misheard spellings appear in the recap, title, ledger events and names, or world pages                                                                                                      |
| Recap link precision                                    | At least one link is kept and 90% of kept links' phrases name their page (name, other name or reference)                                                                                                          |

The checks are deliberately simple text matches. A failure is a pointer to
read the output, not a verdict.
