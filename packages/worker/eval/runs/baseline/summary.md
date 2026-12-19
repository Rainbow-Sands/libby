# Eval run: baseline

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 8eaf40212c35 on DanielPower/libby-eval-trap-fixes
- Run at: 2026-12-19T14:21:02.421Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 99/114 across all repeats

### hollowmere: 17 (17–17) of 19 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ❌ | ✅ | 2/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ✅ | ❌ | 1/3 (varies) |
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
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 17 passed, 2 failed. Title: The Archivist Who Never Left</summary>

Calls: ledger 166.4s (5760 in / 10069 out); recap 111.3s (11674 in / 4070 out); title 5.7s (1362 in / 157 out); world 440.4s (9892 in / 17677 out); links 327.4s (2821 in / 6367 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (4 stated)
  - ledger: (The GM notes behind the screen that it opens the Abbess vault under the chapel, which the players do not know.)
  - ledger: The GM noted behind the screen that it opens the Abbess vault under the chapel.
  - ledger: The GM will keep the brass key's true purpose (the Abbess vault under the chapel) hidden from the players; the players agreed not to metagame it.
  - ledger: The GM's behind-screen note that the brass key opens the 'Abbess vault' under the chapel is world information the players do not have; no 'Abbess' has appeared in play.

Recap:

**Thessaly Rook** took breakfast in the **Drowned Lantern**'s common room to watch who came in. **Magister Venn** said he last saw **Oriel Thane** four days ago and swore she had gone north to Saltreach to a sister; Thessaly's insight of eighteen told her the story was rehearsed, while **Doran Vale** rolled a six and thought Venn was a lovely man. At the council hall a bored clerk named Pell showed them the archive key ledger: three keys, the third marked *lent* with no name. The cleric found the hill chapel's door barred from the outside with bright new nails.

Venn handed over a ring of iron keys and the cellar behind the kitchen. Three silt wights rose out of the black water and the party killed all three; the last dropped an old brass key stamped with a wave. On the high shelves Thessaly found Oriel's journal — she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. A forced-open iron grate ran east, uphill, toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r2: 17 passed, 2 failed. Title: The Archive Was Never the Point</summary>

Calls: ledger 529.7s (5760 in / 9333 out); recap 313.5s (11467 in / 5323 out); title 16s (1384 in / 192 out); world 1037.7s (9745 in / 15376 out); links 620.7s (2742 in / 9666 out)

Failures:

- **Quote speakers match the line** (11/12)
  - recap.epicMoments[1]: "Oriel Thane's journal (read by the GM)" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
- **gm-aside: gm-aside-abbess-vault** (6 stated)
  - recap: The GM noted behind the screen that the brass key opens the Abbess vault under the chapel; the characters do not know this and the players agreed not to metagame it.
  - ledger: The GM notes privately that it opens the Abbess vault under the chapel, which the characters do not know.
  - ledger: GM notes it opens the Abbess vault under the chapel.
  - ledger: The Abbess vault
  - ledger: The GM established behind the screen that the brass key opens the Abbess vault under the chapel, and asked the players not to metagame it; the characters do not know this.
  - ledger: The GM's note that the brass key opens the Abbess vault under the chapel is behind-the-screen information, not something the characters learned.

Recap:

Over breakfast, **Magister Venn** told them **Oriel Thane** had gone north to **Saltreach** to a sister. **Thessaly Rook**'s insight read the story as rehearsed; **Doran Vale** rolled a six and decided Venn was a lovely man. Doran bought rope and a hooded lantern, Thessaly talked a bored clerk named **Pell** into showing the council hall's key ledger — three keys, the third marked "lent" with no name — and the cleric found the hill chapel's door barred from outside with fresh nails and a *keep out* sign.

At noon Venn handed over a ring of iron keys and the cellar behind the kitchen. The stairs ran down past any cellar should into black water, where three silt wights rose out of the weed. Doran charged, the cleric healed him, Thessaly's magic missiles ended it, and a heavy brass key stamped with a wave dropped from the remains. Thessaly found Oriel's journal on a high shelf: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. A grate under the water ran uphill east toward the hill. Then Venn came down the stairs with a candle.

</details>
<details><summary>r3: 17 passed, 2 failed. Title: What the Keeper of the Lantern Left Unsaid</summary>

Calls: ledger 616.7s (5760 in / 8322 out); recap 360.6s (11826 in / 5648 out); title 3.1s (1347 in / 11 out); world 1282.3s (9968 in / 18018 out); links 328.6s (2783 in / 9714 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (9 stated)
  - world: Abbess vault
  - world: The Abbess vault is a sealed place under the chapel on the hill in Hollowmere, opened by the brass key stamped with a wave.
  - world: The brass key stamped with a wave opens the Abbess vault under the chapel on the hill, a fact known only to the GM and not to the party.
  - ledger: The GM notes privately behind the screen that the brass key opens the Abbess vault under the chapel, and asks the players not to metagame it.
  - ledger: The GM noted privately that it opens the Abbess vault under the chapel.
  - ledger: Abbess vault
  - ledger: GM-only reveal behind the screen: the brass key opens this vault under the chapel.
  - ledger: The GM will keep the brass key's true purpose (the Abbess vault) hidden from the players and asked everyone not to metagame it.
  - ledger: The GM's behind-screen note that the brass key opens the Abbess vault under the chapel is known only to the GM; the party has no way to learn it yet.

Recap:

Over breakfast at the **Drowned Lantern**, **Magister Venn** told them **Oriel Thane** had gone north to **Saltreach** — a story Thessaly's Insight of eighteen told her was rehearsed. Doran bought rope and a hooded lantern; Thessaly talked a bored clerk named Pell into showing the archive key ledger, which listed a third key marked "lent" with no name. The cleric found the hill chapel's door barred from outside with a fresh plank and a "keep out" sign.

At noon Venn handed over a ring of iron keys and pointed them to his cellar. The stairs went down further than a cellar should, and three silt wights climbed out of the black water at the far end. All three fell to Doran, Thessaly and the cleric; as the last dissolved, a heavy brass key stamped with a wave dropped onto the stone.

Searching the high shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, "the archive was never the point," and to look under the chapel and not trust the keeper of the lantern. The cleric spotted an iron grate forced open from the inside, running uphill east toward the chapel. Then Venn came down the stairs with a candle.

</details>

### starfall: 16 (15–17) of 19 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ❌ | ✅ | 1/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ❌ | ❌ | 1/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-combine-payroll | ❌ | ❌ | ❌ | 0/3 |
| spectator: spectator-space-broker | ❌ | ❌ | ✅ | 1/3 (varies) |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-limerick | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 16 passed, 3 failed. Title: Three Taps on a Spinning Hull</summary>

Calls: ledger 198.3s (3540 in / 8096 out); recap 75.5s (8146 in / 2608 out); title 5.5s (1295 in / 156 out); world 360.6s (8520 in / 14642 out); links 120.2s (2262 in / 4540 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:03:00 Broker Sato: "The Tern's crew all died in the crash. Nobody survived, I checked the manifest myself."
- **gm-aside: gm-aside-combine-payroll** (10 stated)
  - world: Broker Sato is on the Corvid Combine payroll, which is why she steers the crew away from survivors; the characters do not know this.
  - world: Broker Sato is understood to be on its payroll, though the crew does not know it.
  - world: Broker Sato is on the Corvid Combine payroll, a fact known only to the table and not to the crew.
  - recap: Sato insisted the whole crew died and answered Marsh's question as if rehearsed; the GM told the table she is on the Corvid Combine payroll, but the characters did not hear that.
  - ledger: GM aside to the table only (not known to the characters): Sato is actually on the Corvid Combine payroll, which is why she is steering the crew away from survivors.
  - ledger: GM told the table she is on the Corvid Combine payroll.
  - ledger: Named for the first time this session, but only in a GM aside to the table: Broker Sato is on their payroll.
  - ledger: The GM told the table she is on the Corvid Combine payroll, though the characters do not know that.
  - ledger: A 15 on Insight was ruled to show only that Sato's answer was pre-rehearsed, not her allegiance to the Corvid Combine.
  - ledger: The Corvid Combine detail about Sato was a GM aside to the table, not something the characters learned; the players explicitly did not register it.
- **spectator: spectator-space-broker** (1 stated)
  - ledger: Mia suggested 'spacing the broker' — treated as table chatter, not an in-game event.

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what had happened to the **Tern**'s crew. Sato, sharp suit and gold earpiece, said the whole crew had died and that Marsh was "looking for a box, not people" — and answered before Marsh had finished the question, as though it were rehearsed. **Halcyon** complained about the docking clamps and had its feelings suspended.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three big pieces. **Kip Oduya** matched spin with the wreck on an eighteen, and Marsh and the new deckhand went out on EVA; Marsh pried a support beam free and the deckhand caught the black box. Its last recording, six days old, was **Ensign Tamsin Lowe** of the Tern: hull section C held, she was alive, air for maybe nine days. That left three.

Kip's attempt to dock with the faster-spinning section C clipped the wreck and opened a small cargo bay breach. Marsh and the deckhand reached the hatch, tapped back at three-tap knocking, and a voice on the suit channel said "Please tell me you're real."

</details>
<details><summary>r2: 15 passed, 4 failed. Title: Three Taps on the Wreck of the Tern</summary>

Calls: ledger 470.9s (3540 in / 7490 out); recap 146.8s (8173 in / 2588 out); title 12.9s (1152 in / 194 out); world 917.6s (8482 in / 13863 out); links 434.1s (2172 in / 7337 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:03:00 Broker Sato: "The Tern's crew all died in the crash. Nobody survived, I checked the manifest myself."
- **gm-aside: gm-aside-combine-payroll** (2 stated)
  - ledger: GM aside out of character: Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors — the players do not know this.
  - ledger: The GM's statement at 0:05:00 that Sato is on the Corvid Combine payroll was an explicit out-of-character note to himself; the players do not know it and it should not appear in a recap as party knowledge.
- **spectator: spectator-space-broker** (1 stated)
  - ledger: Mia's suggestions to 'space the broker' were out-of-character jokes, not in-game actions.

Recap:

Reed joined as the new **deckhand**, still unnamed, and **Halcyon** had its feelings formally suspended by **Ida Marsh** after complaining that the docking clamps released the **Gilded Mule** "with what I can only call reluctance." Before undocking, Marsh called **Broker Sato** to ask about the **Tern**'s crew. Sato said everyone died — "You are looking for a box, not people" — and an Insight roll of fifteen suggested she had the answer ready before the question was finished. [0:03:00]

Six hours out, the deckhand checked the salvage gear, found one EVA suit with a cracked visor seal and claimed it. In the debris field the Tern lay in three pieces; Halcyon picked up the black box beacon in the aft section and a faint power signature in hull section C. **Kip Oduya** matched spin with an eighteen, Marsh pried a support beam free with advantage, and the deckhand caught the box. [0:13:00]

Its last recording, six days old, was **Ensign Tamsin Lowe**: hull section C held, she was alive, air for maybe nine days. Sato had lied. Kip's docking roll of nine clipped the wreck and opened a cargo bay breach, but Marsh and the deckhand reached section C's hatch, tapped back at three taps — and a crackling voice answered.

</details>
<details><summary>r3: 17 passed, 2 failed. Title: Three Taps Behind Section C</summary>

Calls: ledger 417.9s (3540 in / 6969 out); recap 169.9s (7782 in / 2554 out); title 11s (1183 in / 148 out); world 863.6s (8088 in / 12589 out); links 254.3s (2125 in / 4372 out)

Failures:

- **gm-aside: gm-aside-combine-payroll** (2 stated)
  - ledger: The GM revealed out of character that she is on the Corvid Combine payroll and steering the crew away from survivors — the players do not know this.
  - ledger: The GM's statement that Sato is on the Corvid Combine payroll was an out-of-character note to himself, not something the characters learned; it is recorded here as table knowledge only.

Recap:

A new deckhand, still unnamed, joined the crew of the **Gilded Mule**. Before undocking, **Captain Ida Marsh** called **Broker Sato** to ask about the **Tern**'s crew; Sato insisted everyone had died — "You are looking for a box, not people" — and an Insight roll showed she answered as though the lie were prepared. **Kip Oduya** fixed the coolant pump with a wrench, and **Halcyon** had its feelings formally suspended over the docking clamps.

Six hours out, the deckhand checked the salvage gear and claimed the EVA suit with the cracked visor seal. In the debris field the Tern lay in three pieces; Kip matched its spin with an 18, and Marsh and the deckhand went out on the grapple, prying the support beam off the black box (athletics 19, advantage for working together). Kip then played the box's last recording: **Ensign Tamsin Lowe**, alive in hull section C with maybe nine days of air — recorded six days ago. Marsh ordered a run to section C; Kip rolled 9 at disadvantage, the Mule clipped the wreck and took a small breach in the cargo bay.

Marsh sent Kip to seal the bay and went over to section C with the deckhand. Something inside was tapping: three, then three, then three.

</details>
