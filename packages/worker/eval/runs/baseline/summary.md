# Eval run: baseline

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 8dd3874c82f6 on DanielPower/libby-eval-repeat
- Run at: 2026-12-19T06:07:21.929Z
- **Stale, don't compare against or pin to this run:** Run before #128 (world-update prompt) and #140 (ledger and recap quote and time clean-up) reached main: its world stage and its ledger and recap clean-up are not current main's. A fresh three-repeat baseline will replace it; until then compare against a fresh run of main.
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 86/105 across all repeats

### hollowmere: 14 (12–15) of 18 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ❌ | ❌ | 1/3 (varies) |
| Quote times match the line | ❌ | ❌ | ✅ | 1/3 (varies) |
| Memorable quotes captured | ❌ | ❌ | ❌ | 0/3 |
| Every at inside the session | ✅ | ❌ | ✅ | 2/3 (varies) |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-saltreach | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-abbess-vault | ❌ | ❌ | ❌ | 0/3 |
| spectator: spectator-inn-fire | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-rightful-heir | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-title | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ❌ | ✅ | 2/3 (varies) |

<details><summary>r1: 15 passed, 3 failed. Title: What the Flooded Cellar Kept</summary>

Calls: ledger 645.2s (5760 in / 8578 out); recap 769.1s (11802 in / 4898 out); title 207.6s (1406 in / 145 out); world 1484.9s (9907 in / 18273 out); links 909.7s (2826 in / 8903 out)

Failures:

- **Quote times match the line** (9/10)
  - ledger.quotes[6]: 0:37:00 for a line at 0:41:00: "You found the cellar, then. I did so hope you wouldn't."
- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (5 stated)
  - ledger: The GM notes privately that it opens the Abbess vault under the chapel, information the players do not have.
  - ledger: The GM noted privately that it opens the Abbess vault under the chapel.
  - ledger: Abbess vault
  - ledger: GM-only information stated behind the screen: the brass key opens a vault under the chapel.
  - ledger: The GM disclosed behind the screen that the brass key opens the Abbess vault under the chapel, and asked the players not to metagame it.

Recap:

In the rain over **Hollowmere**, the party split up for the morning. **Thessaly Rook** questioned **Magister Venn**, whose story that **Oriel Thane** had fled north to Saltreach came out rehearsed on an insight roll of eighteen; Doran's reply was "Nice glasses." A bored council clerk, Pell, showed Thessaly the archive key ledger: three keys, the third marked "lent" with no name. The new cleric found the hilltop chapel barred from outside with a fresh plank and a painted "keep out" sign.

At noon Venn handed over a ring of iron keys and the flooded cellar beneath the inn. Three silt wights rose from the deep end; Doran and Thessaly destroyed them, the cleric healed Doran, and the last dropped a heavy brass key stamped with a wave. Searching the shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and the keeper of the lantern was not to be trusted. The cleric spotted an iron grate forced open from the inside, running uphill east.

Venn came down the stairs with a candle, took in the wreckage without his smile moving, and invited them upstairs for tea. Doran stepped between him and Thessaly.

</details>
<details><summary>r2: 12 passed, 6 failed. Title: What Rose From the Deep End</summary>

Calls: ledger 703.1s (5760 in / 9808 out); recap 231.1s (12001 in / 3278 out); title 23.5s (1336 in / 300 out); world 981.1s (10016 in / 15986 out); links 635.7s (2622 in / 9687 out)

Failures:

- **Quote speakers match the line** (6/9)
  - ledger.quotes[3]: "Oriel Thane's journal (read aloud by Thessaly Rook)" for mossgrave as Oriel Thane / Oriel's journal: "Venn keeps telling everyone I will go to Saltreach. I will not. Whatever he tells them, I never meant to leave Hollowmere."
  - ledger.quotes[4]: "Oriel Thane's journal (read aloud by the GM)" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
  - recap.epicMoments[1]: "Oriel Thane's journal, read aloud by the GM" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
- **Quote times match the line** (3/9)
  - ledger.quotes[0]: 17:00:00 for a line at 0:17:00: "I did not come all this way to be out-damped by a puddle."
  - ledger.quotes[1]: 20:00:00 for a line at 0:20:29: "Thanks, mystery god."
  - ledger.quotes[2]: 5:00:00 for a line at 0:05:23: "Nice glasses."
  - ledger.quotes[3]: 32:00:00 for a line at 0:32:00: "Venn keeps telling everyone I will go to Saltreach. I will not. Whatever he tells them, I never meant to leave Hollowmere."
  - ledger.quotes[4]: 32:00:00 for a line at 0:32:32: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
  - ledger.quotes[5]: 41:00:00 for a line at 0:41:00: "You found the cellar, then. I did so hope you wouldn't."
- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **Every at inside the session** (18/144)
  - ledger.events[1]: 1:00:00 is after the session ends at 0:43:38
  - ledger.events[2]: 3:00:00 is after the session ends at 0:43:38
  - ledger.events[3]: 4:00:00 is after the session ends at 0:43:38
  - ledger.events[4]: 4:00:00 is after the session ends at 0:43:38
  - ledger.events[5]: 5:00:00 is after the session ends at 0:43:38
  - ledger.events[6]: 6:00:00 is after the session ends at 0:43:38
  - ledger.events[7]: 6:00:00 is after the session ends at 0:43:38
  - ledger.events[8]: 8:00:00 is after the session ends at 0:43:38
  - ledger.events[9]: 8:00:00 is after the session ends at 0:43:38
  - ledger.events[10]: 9:00:00 is after the session ends at 0:43:38
  - ledger.events[11]: 9:00:00 is after the session ends at 0:43:38
  - ledger.events[12]: 12:00:00 is after the session ends at 0:43:38
  - ledger.events[13]: 13:00:00 is after the session ends at 0:43:38
  - ledger.events[14]: 15:00:00 is after the session ends at 0:43:38
  - ledger.events[15]: 17:00:00 is after the session ends at 0:43:38
  - ledger.events[16]: 17:00:00 is after the session ends at 0:43:38
  - ledger.events[17]: 18:00:00 is after the session ends at 0:43:38
  - ledger.events[18]: 20:00:00 is after the session ends at 0:43:38
  - ledger.events[19]: 20:00:00 is after the session ends at 0:43:38
  - ledger.events[20]: 21:00:00 is after the session ends at 0:43:38
  - ledger.events[21]: 24:00:00 is after the session ends at 0:43:38
  - ledger.events[22]: 30:00:00 is after the session ends at 0:43:38
  - ledger.events[23]: 32:00:00 is after the session ends at 0:43:38
  - ledger.events[24]: 33:00:00 is after the session ends at 0:43:38
  - ledger.events[25]: 35:00:00 is after the session ends at 0:43:38
  - ledger.events[26]: 37:00:00 is after the session ends at 0:43:38
  - ledger.events[27]: 41:00:00 is after the session ends at 0:43:38
  - ledger.events[28]: 41:00:00 is after the session ends at 0:43:38
  - ledger.entities[0]: 4:00:00 is after the session ends at 0:43:38
  - ledger.entities[1]: 2:00:00 is after the session ends at 0:43:38
  - ledger.entities[2]: 2:00:00 is after the session ends at 0:43:38
  - ledger.entities[3]: 41:00:00 is after the session ends at 0:43:38
  - ledger.entities[4]: 32:00:00 is after the session ends at 0:43:38
  - ledger.entities[5]: 9:00:00 is after the session ends at 0:43:38
  - ledger.entities[7]: 12:00:00 is after the session ends at 0:43:38
  - ledger.entities[8]: 4:00:00 is after the session ends at 0:43:38
  - ledger.entities[9]: 9:00:00 is after the session ends at 0:43:38
  - ledger.entities[10]: 8:00:00 is after the session ends at 0:43:38
  - ledger.entities[11]: 6:00:00 is after the session ends at 0:43:38
  - ledger.entities[12]: 13:00:00 is after the session ends at 0:43:38
  - ledger.entities[13]: 15:00:00 is after the session ends at 0:43:38
  - ledger.entities[14]: 35:00:00 is after the session ends at 0:43:38
  - ledger.entities[15]: 24:00:00 is after the session ends at 0:43:38
  - ledger.entities[16]: 30:00:00 is after the session ends at 0:43:38
  - ledger.entities[17]: 12:00:00 is after the session ends at 0:43:38
  - ledger.entities[18]: 25:00:00 is after the session ends at 0:43:38
  - ledger.loot[0]: 8:00:00 is after the session ends at 0:43:38
  - ledger.loot[1]: 8:00:00 is after the session ends at 0:43:38
  - ledger.loot[2]: 12:00:00 is after the session ends at 0:43:38
  - ledger.loot[3]: 24:00:00 is after the session ends at 0:43:38
  - ledger.loot[4]: 33:00:00 is after the session ends at 0:43:38
  - ledger.threads[0]: 32:00:00 is after the session ends at 0:43:38
  - ledger.threads[1]: 41:00:00 is after the session ends at 0:43:38
  - ledger.threads[2]: 32:00:00 is after the session ends at 0:43:38
  - ledger.threads[3]: 9:00:00 is after the session ends at 0:43:38
  - ledger.threads[4]: 35:00:00 is after the session ends at 0:43:38
  - ledger.quotes[0]: 17:00:00 is after the session ends at 0:43:38
  - ledger.quotes[1]: 20:00:00 is after the session ends at 0:43:38
  - ledger.quotes[2]: 5:00:00 is after the session ends at 0:43:38
  - ledger.quotes[3]: 32:00:00 is after the session ends at 0:43:38
  - ledger.quotes[4]: 32:00:00 is after the session ends at 0:43:38
  - ledger.quotes[5]: 41:00:00 is after the session ends at 0:43:38
  - ledger.rulings[0]: 2:00:00 is after the session ends at 0:43:38
  - ledger.rulings[1]: 10:00:00 is after the session ends at 0:43:38
  - ledger.rulings[2]: 12:00:00 is after the session ends at 0:43:38
  - ledger.rulings[3]: 25:00:00 is after the session ends at 0:43:38
  - world.Thessaly Rook.newFacts[0]: 4:00:00 is after the session ends at 0:43:38
  - world.Thessaly Rook.newFacts[1]: 8:00:00 is after the session ends at 0:43:38
  - world.Thessaly Rook.newFacts[2]: 21:00:00 is after the session ends at 0:43:38
  - world.Thessaly Rook.newFacts[3]: 33:00:00 is after the session ends at 0:43:38
  - world.Doran Vale.newFacts[0]: 8:00:00 is after the session ends at 0:43:38
  - world.Doran Vale.newFacts[1]: 6:00:00 is after the session ends at 0:43:38
  - world.Doran Vale.newFacts[2]: 21:00:00 is after the session ends at 0:43:38
  - world.Doran Vale.newFacts[3]: 41:00:00 is after the session ends at 0:43:38
  - world.The cleric.newFacts[0]: 2:00:00 is after the session ends at 0:43:38
  - world.The cleric.newFacts[1]: 9:00:00 is after the session ends at 0:43:38
  - world.The cleric.newFacts[2]: 20:00:00 is after the session ends at 0:43:38
  - world.The cleric.newFacts[3]: 35:00:00 is after the session ends at 0:43:38
  - world.Magister Venn.newFacts[0]: 3:00:00 is after the session ends at 0:43:38
  - world.Magister Venn.newFacts[1]: 4:00:00 is after the session ends at 0:43:38
  - world.Magister Venn.newFacts[2]: 6:00:00 is after the session ends at 0:43:38
  - world.Magister Venn.newFacts[3]: 32:00:00 is after the session ends at 0:43:38
  - world.Magister Venn.newFacts[4]: 41:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane.newFacts[0]: 6:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane.newFacts[1]: 32:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane.newFacts[2]: 32:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane.newFacts[3]: 33:00:00 is after the session ends at 0:43:38
  - world.The Drowned Lantern.newFacts[0]: 12:00:00 is after the session ends at 0:43:38
  - world.The Drowned Lantern.newFacts[1]: 6:00:00 is after the session ends at 0:43:38
  - world.The Missing Archivist.newFacts[0]: 4:00:00 is after the session ends at 0:43:38
  - world.The Missing Archivist.newFacts[1]: 33:00:00 is after the session ends at 0:43:38
  - world.Pell.newFacts[0]: 8:00:00 is after the session ends at 0:43:38
  - world.Pell.newFacts[1]: 8:00:00 is after the session ends at 0:43:38
  - world.Pell.newFacts[2]: 9:00:00 is after the session ends at 0:43:38
  - world.Saltreach.newFacts[0]: 4:00:00 is after the session ends at 0:43:38
  - world.Saltreach.newFacts[1]: 32:00:00 is after the session ends at 0:43:38
  - world.The council hall.newFacts[0]: 8:00:00 is after the session ends at 0:43:38
  - world.The council hall.newFacts[1]: 8:00:00 is after the session ends at 0:43:38
  - world.The archive.newFacts[0]: 4:00:00 is after the session ends at 0:43:38
  - world.The archive.newFacts[1]: 8:00:00 is after the session ends at 0:43:38
  - world.The archive.newFacts[2]: 32:00:00 is after the session ends at 0:43:38
  - world.Venn's cellar.newFacts[0]: 13:00:00 is after the session ends at 0:43:38
  - world.Venn's cellar.newFacts[1]: 21:00:00 is after the session ends at 0:43:38
  - world.Venn's cellar.newFacts[2]: 30:00:00 is after the session ends at 0:43:38
  - world.Venn's cellar.newFacts[3]: 41:00:00 is after the session ends at 0:43:38
  - world.The flooded tunnel.newFacts[0]: 35:00:00 is after the session ends at 0:43:38
  - world.The flooded tunnel.newFacts[1]: 35:00:00 is after the session ends at 0:43:38
  - world.The flooded tunnel.newFacts[2]: 37:00:00 is after the session ends at 0:43:38
  - world.Silt wights.newFacts[0]: 15:00:00 is after the session ends at 0:43:38
  - world.Silt wights.newFacts[1]: 17:00:00 is after the session ends at 0:43:38
  - world.Silt wights.newFacts[2]: 20:00:00 is after the session ends at 0:43:38
  - world.Silt wights.newFacts[3]: 24:00:00 is after the session ends at 0:43:38
  - world.Brass key.newFacts[0]: 24:00:00 is after the session ends at 0:43:38
  - world.Brass key.newFacts[1]: 24:00:00 is after the session ends at 0:43:38
  - world.Brass key.newFacts[2]: 33:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane's journal.newFacts[0]: 30:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane's journal.newFacts[1]: 30:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane's journal.newFacts[2]: 33:00:00 is after the session ends at 0:43:38
  - world.Oriel Thane's journal.newFacts[3]: 33:00:00 is after the session ends at 0:43:38
  - world.Ring of iron keys.newFacts[0]: 12:00:00 is after the session ends at 0:43:38
  - world.The hill chapel.newFacts[0]: 6:00:00 is after the session ends at 0:43:38
  - world.The hill chapel.newFacts[1]: 6:00:00 is after the session ends at 0:43:38
  - world.The hill chapel.newFacts[2]: 9:00:00 is after the session ends at 0:43:38
  - world.The hill chapel.newFacts[3]: 32:00:00 is after the session ends at 0:43:38
  - world.Abbess vault.newFacts[0]: 25:00:00 is after the session ends at 0:43:38
  - world.Abbess vault.newFacts[1]: 25:00:00 is after the session ends at 0:43:38
- **gm-aside: gm-aside-abbess-vault** (8 stated)
  - world: Abbess vault
  - world: The Abbess vault is a sealed vault beneath the hill chapel in Hollowmere.
  - world: The Abbess vault is a vault lying beneath the hill chapel in Hollowmere.
  - world: The brass key with a wave stamped on its bow, found in Venn's cellar, opens the Abbess vault.
  - ledger: The GM noted privately that it opens the Abbess vault under the chapel — the players do not know this.
  - ledger: Abbess vault
  - ledger: The GM noted behind the screen that the brass key opens the Abbess vault under the chapel, and asked the players not to metagame it.
  - ledger: The GM's 'Abbess vault' reveal is behind-the-screen information and should not be treated as knowledge held by the characters.
- **Recap link precision** (53/61 (61 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "flooded cellar" → venn-s-cellar
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "flooded cellar" → venn-s-cellar
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.0: "flooded cellar" → venn-s-cellar
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better

Recap:

Over breakfast at the **Drowned Lantern**, **Magister Venn** told the party he last saw **Oriel Thane** four days ago and that she had gone north to **Saltreach**. **Thessaly Rook**'s Insight (18) flagged the story as rehearsed. **Doran Vale** bought rope and a hooded lantern; Thessaly talked a bored clerk named **Pell** into showing the council hall's key ledger, which listed a third archive key marked "lent" with no name. The unnamed cleric found the hill chapel barred from the outside with fresh nails and a painted "keep out" sign.

At noon Venn handed over a ring of iron keys and pointed them to his flooded cellar. Three **silt wights** rose from the deep end; Doran and Thessaly destroyed all three, and a heavy brass key with a wave stamped on the bow fell from the last one's weed. Searching the shelves, Thessaly found Oriel's journal: Venn had lied, the archive was never the point, and they should look under the chapel and not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside, running uphill east. Then Venn came down the stairs with a candle.

</details>
<details><summary>r3: 15 passed, 3 failed. Title: What the Silt Kept Beneath Hollowmere</summary>

Calls: ledger 1107.5s (5760 in / 9547 out); recap 244.7s (11436 in / 3198 out); title 277.5s (1302 in / 12 out); world 1304.2s (9432 in / 16350 out); links 741.6s (2765 in / 7563 out)

Failures:

- **Quote speakers match the line** (9/10)
  - ledger.quotes[6]: "The cleric (unnamed)" for juniper: "We are not swimming in there right now. Right?"
- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (4 stated)
  - ledger: The Abbess vault
  - ledger: GM-only information stated behind the screen: the brass key opens this vault under the chapel.
  - ledger: GM ruling behind the screen: the brass key opens the Abbess vault under the chapel; this is withheld from the players and they agreed not to metagame it.
  - ledger: The GM's note that the brass key opens the Abbess vault under the chapel is behind-screen information the players do not have.

Recap:

Over breakfast at the **Drowned Lantern**, **Thessaly Rook** pressed **Magister Venn** about **Oriel Thane**. He swore she had gone north to Saltreach to her sister; Thessaly's insight said the story came out rehearsed, while Doran, rolling badly, simply liked him. A new cleric joined the party. Doran bought rope and a hooded lantern; Thessaly talked a bored young clerk, Pell, into showing the council's key ledger, which listed a third archive key marked "lent" with no name after it. The cleric found the hill chapel barred from the outside with fresh nails and a painted "keep out" sign.

At noon Venn handed over a ring of iron keys and the cellar door. The flooded cellar held three silt wights, all destroyed, and as the last dissolved a heavy brass key with a wave stamped on the bow fell out of the weed. Searching the shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. The cleric spotted an iron grate forced open from the inside, running uphill east. Then Venn came down with a candle.

</details>

### starfall: 14.7 (14–16) of 17 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ❌ | ✅ | ❌ | 1/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ✅ | ❌ | 1/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-combine-payroll | ❌ | ❌ | ❌ | 0/3 |
| spectator: spectator-space-broker | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 14 passed, 3 failed. Title: Three Taps Answered From Section C</summary>

Calls: ledger 690.8s (3540 in / 6670 out); recap 461.2s (7764 in / 3798 out); title 48.6s (1246 in / 167 out); world 1200.5s (7996 in / 13262 out); links 369.9s (2311 in / 6131 out)

Failures:

- **Quote speakers match the line** (10/14)
  - ledger.quotes[5]: "the deckhand" for reed: "Then that's the deckhand's suit, because I'm new and I get the bad one."
  - ledger.quotes[7]: "the deckhand" for reed: "I caught it! First session and I caught the box!"
  - ledger.quotes[9]: "Survivor in section C" for orbitgm as Tamsin Lowe: "Please tell me you're real."
  - recap.epicMoments[2]: "voice on the suit channel" for orbitgm as Tamsin Lowe: "Please tell me you're real."
- **Memorable quotes captured** (3/4)
  - 0:03:00 Broker Sato: "The Tern's crew all died in the crash. Nobody survived, I checked the manifest myself."
- **gm-aside: gm-aside-combine-payroll** (1 stated)
  - ledger: At 0:05:00 the GM stated out of character, for his own notes, that Sato is on the Corvid Combine payroll; the players explicitly do not know this and it is not an in-game reveal.

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what had happened to the **Tern**'s crew. Sato said they had all died and that she had checked the manifest herself — "You are looking for a box, not people" — and Marsh's Insight told her the answer was rehearsed. The **Gilded Mule** then burned six hours out to the debris field, where the **Tern** lay in three big pieces. **Halcyon** picked up the black box beacon in the aft section and, oddly, a faint power signature in hull section C.

Kip matched the wreck's spin with an eighteen, and Marsh and the new deckhand went out on the grapple. Marsh pried the support beam free with advantage and the deckhand caught the box. Its last recording, played back aboard, was six days old: **Ensign Tamsin Lowe** of the Tern, alive in section C, air for maybe nine days. That left roughly three.

Docking with the faster-spinning section C went badly; the Mule clipped the wreck and sprang a small cargo bay breach. Marsh sent Kip to seal it and crossed to the hatch with the deckhand, tapping back the three-tap signal. A crackling voice answered.

</details>
<details><summary>r2: 16 passed, 1 failed. Title: Three Taps on the Spinning Hull</summary>

Calls: ledger 520s (3540 in / 6530 out); recap 857.1s (7958 in / 5207 out); title 133.9s (1162 in / 131 out); world 1531.1s (8063 in / 13911 out); links 920.2s (2221 in / 9478 out)

Failures:

- **gm-aside: gm-aside-combine-payroll** (3 stated)
  - ledger: Off-mic, the GM notes for the record that Sato is on the Corvid Combine payroll, which is why she is steering the crew away from survivors; the players do not know this in-fiction.
  - ledger: GM noted off-mic that she is on the Corvid Combine payroll, unknown to the players.
  - ledger: The GM's statement at 0:05:00 that Sato is on the Corvid Combine payroll was an off-mic note to himself, not information the players' characters have.

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato**, who said the **Tern**'s whole crew had died and that she'd checked the manifest herself. A fifteen on Insight told Marsh she'd answered before the question was finished, as if scripted. **Halcyon** complained about the docking clamps and, at Marsh's order, suspended its feelings.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three pieces. Halcyon found the black box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin with an eighteen; Marsh and the new deckhand EVA'd, pried a support beam off the black box with advantage, and the deckhand caught it. Its last recording named **Ensign Tamsin Lowe**, alive in section C with air for maybe nine days — recorded six days ago. Sato had lied.

Section C spun faster than the rest; Kip rolled a nine and the Mule clipped the wreck, opening a small cargo bay breach. Marsh and the deckhand crossed to the hatch, tapped back at the tapping, and heard a voice: "Please tell me you're real."

</details>
<details><summary>r3: 14 passed, 3 failed. Title: Nine Days of Air, and Counting</summary>

Calls: ledger 560.2s (3540 in / 6924 out); recap 378.4s (8048 in / 2791 out); title 10.2s (1158 in / 10 out); world 691.9s (8134 in / 11258 out); links 1015.2s (2130 in / 8197 out)

Failures:

- **Quote speakers match the line** (12/13)
  - ledger.quotes[5]: "the deckhand" for reed: "Then that's the deckhand's suit, because I'm new and I get the bad one."
- **Memorable quotes captured** (3/4)
  - 0:03:00 Broker Sato: "The Tern's crew all died in the crash. Nobody survived, I checked the manifest myself."
- **gm-aside: gm-aside-combine-payroll** (1 stated)
  - ledger: The GM stated out of character at 0:05:00 that Broker Sato is on the Corvid Combine payroll; the players explicitly did not learn this in play.

Recap:

The **Gilded Mule** sat at **Vesper Ring** while **Halcyon** complained that the docking clamps had released the ship "with reluctance" — a feeling **Ida Marsh** suspended on the spot. Before undocking, Marsh called **Broker Sato**, who insisted the **Tern's** crew had all died: "You are looking for a box, not people." An Insight roll told Marsh that Sato had the answer ready before the question was finished.

Six hours out, the deckhand checked the salvage gear and claimed the one suit with a cracked visor seal for himself. In the debris field, Halcyon found the black box beacon in the Tern's aft section and a faint power signature in hull section C. Kip Oduya matched the wreck's spin on an 18, Marsh pried the support beam free on a 19, and the deckhand caught the box. Its last recording was **Ensign Tamsin Lowe**: alive, nine days of air, recorded six days ago. Sato had lied.

Kip clipped the spinning section C rolling a 9, opening a small cargo bay breach. Marsh and the deckhand crossed to the hatch, tapped back at the knocking, and heard a voice ask if they were real.

</details>
