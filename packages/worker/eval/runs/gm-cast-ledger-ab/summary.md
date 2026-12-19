# Ledger place coverage A/B for the GM cast legend (PR #125)

## Why this exists

With the first version of the new cast block, the starfall ledger listed the
Hull section C location much less often than main did. The Debris field was
also listed less often. A place missing from the ledger goes missing from the
wiki. This folder records how the cause was found and checks the fix.

## Method

`ledger-ab.mjs` makes one ledger call over a fixture's fixed transcript. The
only things that vary are the cast legend (`old` = main's characters-only
legend, `new` = the full table) and the cast rule in the system prompt:

- `old` is main's rule. With `old`, the script also undoes this PR's entities
  and quotes wording, so `old old` is byte-for-byte main's ledger prompt. This
  was checked.
- `current` is the prompt in `src/prompts.ts` when the run was made.
- A file path substitutes those two rule lines (`rule-E.txt`, `rule-F.txt`).

Each run records whether the ledger's entities include Hull section C and the
Debris field. It also records whether a quote is credited to "deckhand" or
"cleric" (both F1 failures) and the eval's quote-speaker check. Every run is
one line of `results.jsonl`.

Model: `qwen4-35b-a3b` at `http://localhost:9292/v1`, with the eval's settings
(temperature 0.15, thinking budget 8192).

## Results (starfall unless noted)

| Variant | Runs | Hull section C | Debris field | Quote credited to "deckhand" |
|---|---|---|---|---|
| main (`old old`) | 5 | 5 | 5 | 4 |
| new legend, main's rule | 4 | 4 | 3 | 4 |
| main's legend, PR rule v2 | 4 | 3 | 1 | 1 |
| E: rule v2, guest sentence made neutral | 4 | 3 | 3 | 1 |
| F: rule v2 without "never by a class, job or role you guessed" | 4 | 4 | 4 | 2 |
| G: rule v2 + entities ask for described places | 4 | 4 | 4 | 1 |
| final (scoped clause + G + quotes credit line) | 5 | **5** | **5** | **0** |

Earlier runs of PR rule v2, from before this folder: Hull section C was in 1 of 5
ledgers (3 fixed-input runs and the 2 eval runs) and the Debris field in 2 of 5.

Hollowmere, quotes credited to a guessed class ("the cleric", "juniper's
cleric", "Unnamed cleric"):

| Variant | Runs | Quote credited to a "cleric" | Locations listed |
|---|---|---|---|
| main | 2 | 0 (juniper not quoted) | 9–10 |
| final, first try ("credit … to their username") | 3 | 2 | 10 |
| final, second try ("username alone … even one the table mentions") | 4 | 1 | 8–10 |
| final (adds the quotes credit line) | 5 | **0** | 8–10 |

## Findings

- **The cause** is the rule, not the legend. With the new legend and main's
  rule, places held. With main's legend and the new rule, they dropped. Within
  the rule, the clause "refer to them by their username, never by a class, job
  or role you guessed" did it: dropping it (F) brought places back to 4/4. It
  seems to have made the model wary of naming anything by a description,
  places included. The guest wording (E) was not the cause.
- **Dropping the clause brought the F1 failure back:** reed was credited as
  "the deckhand" in 2 of 4 runs.
- **The final wording keeps both:**
  - The clause is scoped to whose lines and actions they are ("credit their
    lines and actions to their username alone, never to a class, job or role,
    even one the table mentions").
  - The entities bullet asks for "places the party visits or explores, even
    ones known only by a description".
  - The quotes bullet says to "credit each to the character the cast legend
    names, the NPC speaking, or the username of anyone without a character".
- **Quote-speaker failures still left** in the final runs are an NPC's journal
  being credited to the player who found it (1 hollowmere run). They aren't
  F1 failures.

## Not done

A full eval run with the final prompt (`gm-cast-3`) was stopped after
hollowmere's world stage, to free the shared model for other work. It is not
committed. `gm-cast-2` is the latest full run, from the previous wording.
