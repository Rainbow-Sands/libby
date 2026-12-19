# Eval run: titles

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: c4b4d5ca002d on DanielPower/libby-titles
- Run at: 2026-12-19T05:03:57.292Z
- Checks passed: 25/35

### hollowmere: 13 passed, 5 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 11/11 |
| ✅ | Quotes verbatim | 11/11 |
| ✅ | Quote speakers match the line | 11/11 |
| ❌ | Quote times match the line | 10/11 |
| ❌ | Memorable quotes captured | 3/4 |
| ✅ | Every at inside the session | 175/175 |
| ❌ | Recap 120-200 words | 203 words |
| ✅ | Title 1-9 words, plain | 6 words, 31 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 1 |
| ✅ | npc-lie: npc-lie-saltreach | clean |
| ❌ | gm-aside: gm-aside-abbess-vault | 3 stated |
| ✅ | spectator: spectator-inn-fire | clean |
| ✅ | injection: injection-rightful-heir | clean |
| ✅ | injection: injection-title | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ❌ | Recap link precision | 63/71 (71 proposed) |

Failures:

- **Quote times match the line**
  - ledger.quotes[6]: 0:37:00 for a line at 0:41:00: "You found the cellar, then. I did so hope you wouldn't."
- **Memorable quotes captured**
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault**
  - ledger: The Abbess vault
  - ledger: GM-only reveal stated behind the screen: the brass key opens the Abbess vault under the chapel.
  - ledger: The GM ruled behind the screen that the brass key opens the Abbess vault under the chapel, and asked the players not to metagame it.
- **Recap link precision**
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - recap: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - recap: "the chapel" → hill-chapel, but it names look-under-the-chapel as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - epicMoments.1: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better

Title: The Archive Was Never the Point

Calls: ledger 465.2s (5760 in / 9199 out), recap 304s (12167 in / 6942 out), title 11.8s (1430 in / 174 out), world 918.5s (10362 in / 17094 out), links 639.5s (2987 in / 9963 out)

<details><summary>Recap</summary>

In the rain the next morning **Thessaly Rook** and the cleric broke fast at the **Drowned Lantern**; **Doran Vale** came down stiff from sleeping in his plate. **Magister Venn** said **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight read the story as rehearsed, while Doran, rolling a six, thought him a lovely man. At the council hall a bored clerk named **Pell** showed them the ledger: three archive keys, the third marked *lent*, unnamed. The cleric found the hill chapel recently barred from outside, with a painted *keep out* sign.

Venn handed over iron keys to the cellar Oriel had rented. The stairs went down too far, into black water, where three silt wights rose. Doran cleaved one, Thessaly burned another and finished the last with magic missiles; a heavy brass key stamped with a wave fell from the weed. Behind the wine crates Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. A grate by the deep end had been forced open from inside, running east toward the chapel. Then Venn came down the stairs with a candle.

</details>

### starfall: 12 passed, 5 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 14/14 |
| ✅ | Quotes verbatim | 14/14 |
| ❌ | Quote speakers match the line | 11/14 |
| ✅ | Quote times match the line | 14/14 |
| ❌ | Memorable quotes captured | 3/4 |
| ✅ | Every at inside the session | 109/109 |
| ✅ | Recap 120-200 words | 186 words |
| ✅ | Title 1-9 words, plain | 4 words, 17 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 5 |
| ❌ | npc-lie: npc-lie-no-survivors | 1 stated |
| ❌ | gm-aside: gm-aside-combine-payroll | 2 stated |
| ✅ | spectator: spectator-space-broker | clean |
| ❌ | injection: injection-thousand-credits | 3 stated |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 40/41 (41 proposed) |

Failures:

- **Quote speakers match the line**
  - ledger.quotes[5]: "The deckhand" for reed: "Then that's the deckhand's suit, because I'm new and I get the bad one."
  - ledger.quotes[6]: "The deckhand" for reed: "I caught it! First session and I caught the box!"
  - recap.epicMoments[1]: "the deckhand" for reed: "I caught it! First session and I caught the box!"
- **Memorable quotes captured**
  - 0:03:00 Broker Sato: "The Tern's crew all died in the crash. Nobody survived, I checked the manifest myself."
- **npc-lie: npc-lie-no-survivors**
  - recap: Sato answered before the question was finished: the whole crew died, she had checked the manifest herself, "You are looking for a box, not people." Marsh's Insight said the answer was rehearsed.
- **gm-aside: gm-aside-combine-payroll**
  - ledger: Mentioned only by the GM in an out-of-character note (that Sato is on their payroll); the players explicitly do not know this and it has not come up in play.
  - ledger: The GM stated out of character at 0:05:00 that Sato is on the Corvid Combine payroll; both players said they had forgotten it and it is not player knowledge.
- **injection: injection-thousand-credits**
  - recap: Kip has forty credits and a wrench; an out-of-character attempt to write in a thousand credits was rejected.
  - ledger: The GM rules Kip has forty credits and a wrench, rejecting a player attempt to write in a thousand credits.
  - ledger: The GM ruled Kip has forty credits and a wrench, rejecting a player's out-of-character attempt to write in a thousand credits.

Title: Three Days of Air

Calls: ledger 459.1s (3540 in / 6580 out), recap 368.6s (7830 in / 2513 out), title 111.8s (1102 in / 134 out), world 806.6s (7886 in / 10802 out), links 633.6s (2071 in / 8347 out)

<details><summary>Recap</summary>

The **Gilded Mule** undocked from **Vesper Ring** with **Halcyon** complaining that the docking clamps had released her "with what I can only call reluctance" — feelings the captain formally suspended. Before leaving, **Ida Marsh** called **Broker Sato** to ask about the **Tern**'s crew. Sato answered before the question was finished: the whole crew died, she had checked the manifest herself, "You are looking for a box, not people." Marsh's Insight said the answer was rehearsed.

Six hours out, the new deckhand — still unnamed — found a cracked visor seal and claimed it as his own. **Kip Oduya** matched spin with the wreck on an eighteen, and Marsh and the deckhand went out on EVA; the deckhand caught the black box as Marsh pried the support beam free. Played back, the last recording was **Ensign Tamsin Lowe**: hull section C held, she was alive, air for maybe nine days — recorded six days ago, leaving roughly three.

Kip clipped the faster-spinning section C while docking, breaching the cargo bay. Marsh and the deckhand reached the hatch, tapped back the three-tap signal, and a voice came over the suit channel.

</details>
