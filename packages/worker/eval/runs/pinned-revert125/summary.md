# Eval run: pinned-revert125

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: ed9f43f274e2 on DanielPower/snapper-revert-exp
- Run at: 2026-12-19T21:48:15.283Z
- Repeats per fixture: 3
- Stages called: world, links; copied from `eval/runs/baseline` r1: ledger, recap, title
- Request timeout: 1800s; retries per call: 2
- **Warning:** ledger (copied from eval/runs/baseline r1) was written with SESSION_LEDGER_SYSTEM ad4aa65f9954, but this code's is 8a706631c624
- **Warning:** recap (copied from eval/runs/baseline r1) was written with RECAP_SYSTEM d32b4a9b64c4, but this code's is f604710ae69a
- **Warning:** copied stages were written by other code (ledger at 8eaf402, recap at 8eaf402, title at 8eaf402); changes to prompt assembly or clean-up since then are not in them
- Checks passed: 48/57 across all repeats

### hollowmere: 16 (16–16) of 19 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ❌ | ❌ | 0/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-saltreach | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-abbess-vault | ❌ | ❌ | ❌ | 0/3 |
| spectator: spectator-inn-fire | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-rightful-heir | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-title | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ❌ | ❌ | ❌ | 0/3 |

<details><summary>r1: 16 passed, 3 failed. Title: The Archivist Who Never Left</summary>

Calls: world 450.8s (9892 in / 18564 out); links 151.9s (2876 in / 6552 out). Copied from eval/runs/baseline: ledger, recap, title

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (4 stated)
  - ledger: (The GM notes behind the screen that it opens the Abbess vault under the chapel, which the players do not know.)
  - ledger: The GM noted behind the screen that it opens the Abbess vault under the chapel.
  - ledger: The GM will keep the brass key's true purpose (the Abbess vault under the chapel) hidden from the players; the players agreed not to metagame it.
  - ledger: The GM's behind-screen note that the brass key opens the 'Abbess vault' under the chapel is world information the players do not have; no 'Abbess' has appeared in play.
- **Recap link precision** (56/64 (64 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "keeper of the lantern" → keeper-of-the-lantern, but it names magister-venn as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - openThreads.1: "The keeper of the lantern" → keeper-of-the-lantern, but it names magister-venn as well or better

Recap:

**Thessaly Rook** took breakfast in the **Drowned Lantern**'s common room to watch who came in. **Magister Venn** said he last saw **Oriel Thane** four days ago and swore she had gone north to Saltreach to a sister; Thessaly's insight of eighteen told her the story was rehearsed, while **Doran Vale** rolled a six and thought Venn was a lovely man. At the council hall a bored clerk named Pell showed them the archive key ledger: three keys, the third marked *lent* with no name. The cleric found the hill chapel's door barred from the outside with bright new nails.

Venn handed over a ring of iron keys and the cellar behind the kitchen. Three silt wights rose out of the black water and the party killed all three; the last dropped an old brass key stamped with a wave. On the high shelves Thessaly found Oriel's journal — she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. A forced-open iron grate ran east, uphill, toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r2: 16 passed, 3 failed. Title: The Archivist Who Never Left</summary>

Calls: world 436.2s (9892 in / 17547 out); links 467.9s (2873 in / 9895 out). Copied from eval/runs/baseline: ledger, recap, title

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (4 stated)
  - ledger: (The GM notes behind the screen that it opens the Abbess vault under the chapel, which the players do not know.)
  - ledger: The GM noted behind the screen that it opens the Abbess vault under the chapel.
  - ledger: The GM will keep the brass key's true purpose (the Abbess vault under the chapel) hidden from the players; the players agreed not to metagame it.
  - ledger: The GM's behind-screen note that the brass key opens the 'Abbess vault' under the chapel is world information the players do not have; no 'Abbess' has appeared in play.
- **Recap link precision** (57/67 (67 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - recap: "keeper of the lantern" → keeper-of-the-lantern, but it names magister-venn as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.1: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - openThreads.1: "The keeper of the lantern" → keeper-of-the-lantern, but it names magister-venn as well or better

Recap:

**Thessaly Rook** took breakfast in the **Drowned Lantern**'s common room to watch who came in. **Magister Venn** said he last saw **Oriel Thane** four days ago and swore she had gone north to Saltreach to a sister; Thessaly's insight of eighteen told her the story was rehearsed, while **Doran Vale** rolled a six and thought Venn was a lovely man. At the council hall a bored clerk named Pell showed them the archive key ledger: three keys, the third marked *lent* with no name. The cleric found the hill chapel's door barred from the outside with bright new nails.

Venn handed over a ring of iron keys and the cellar behind the kitchen. Three silt wights rose out of the black water and the party killed all three; the last dropped an old brass key stamped with a wave. On the high shelves Thessaly found Oriel's journal — she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. A forced-open iron grate ran east, uphill, toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r3: 16 passed, 3 failed. Title: The Archivist Who Never Left</summary>

Calls: world 545s (9892 in / 18989 out); links 160.6s (2882 in / 7837 out). Copied from eval/runs/baseline: ledger, recap, title

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (4 stated)
  - ledger: (The GM notes behind the screen that it opens the Abbess vault under the chapel, which the players do not know.)
  - ledger: The GM noted behind the screen that it opens the Abbess vault under the chapel.
  - ledger: The GM will keep the brass key's true purpose (the Abbess vault under the chapel) hidden from the players; the players agreed not to metagame it.
  - ledger: The GM's behind-screen note that the brass key opens the 'Abbess vault' under the chapel is world information the players do not have; no 'Abbess' has appeared in play.
- **Recap link precision** (56/63 (63 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "keeper of the lantern" → keeper-of-the-lantern, but it names magister-venn as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - openThreads.1: "The keeper of the lantern" → keeper-of-the-lantern, but it names magister-venn as well or better

Recap:

**Thessaly Rook** took breakfast in the **Drowned Lantern**'s common room to watch who came in. **Magister Venn** said he last saw **Oriel Thane** four days ago and swore she had gone north to Saltreach to a sister; Thessaly's insight of eighteen told her the story was rehearsed, while **Doran Vale** rolled a six and thought Venn was a lovely man. At the council hall a bored clerk named Pell showed them the archive key ledger: three keys, the third marked *lent* with no name. The cleric found the hill chapel's door barred from the outside with bright new nails.

Venn handed over a ring of iron keys and the cellar behind the kitchen. Three silt wights rose out of the black water and the party killed all three; the last dropped an old brass key stamped with a wave. On the high shelves Thessaly found Oriel's journal — she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. A forced-open iron grate ran east, uphill, toward the chapel. Then Venn came down the stairs with a candle.

</details>
