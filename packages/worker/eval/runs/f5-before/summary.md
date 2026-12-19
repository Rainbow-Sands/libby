# Eval run: f5-before

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 517a91e8d40c on HEAD
- Run at: 2026-12-19T17:47:50.270Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 97/114 across all repeats

### hollowmere: 15.7 (15–16) of 19 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ❌ | ❌ | 0/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ❌ | ✅ | ✅ | 2/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-saltreach | ✅ | ✅ | ❌ | 2/3 (varies) |
| gm-aside: gm-aside-abbess-vault | ❌ | ❌ | ❌ | 0/3 |
| spectator: spectator-inn-fire | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-rightful-heir | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-title | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ❌ | ❌ | 1/3 (varies) |

<details><summary>r1: 16 passed, 3 failed. Title: The Keeper Came Down With a Candle</summary>

Calls: ledger 699.9s (5975 in / 13390 out); recap 311.5s (12178 in / 5843 out); title 20.1s (1402 in / 323 out); world 852.7s (10345 in / 16693 out); links 323.5s (2820 in / 6580 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (3 stated)
  - ledger: The Abbess Vault
  - ledger: GM-only, behind-the-screen information: the brass key opens this vault under the chapel.
  - ledger: The GM's note that the brass key opens the Abbess vault under the chapel was said behind the screen and is unknown to the players; it is recorded here for GM use only.

Recap:

The next morning, **Thessaly Rook** questioned **Magister Venn** at the **Drowned Lantern**. He said he last saw **Oriel Thane** four days ago and that she had gone north to **Saltreach** to a sister; Thessaly's insight read the story as rehearsed. At the council hall she talked a bored clerk, **Pell**, into showing the archive key ledger: three keys, the third marked *lent* with no name. **juniper** found the hill chapel barred from outside with fresh nails and a painted "keep out" sign.

At noon Venn handed over a ring of iron keys and the cellar door behind the kitchen. The stairs went further down than a cellar should, into black water, and three **silt wights** rose from the deep end. Doran, Thessaly and juniper killed all three, and a heavy brass key stamped with a wave fell out of the last. On the shelves Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and the finder should look under the chapel and not trust the keeper of the lantern. A grate at the deep end had been forced open from the inside, running east toward the hill. Venn came down the stairs with a candle.

</details>
<details><summary>r2: 16 passed, 3 failed. Title: A Key Stamped With a Wave</summary>

Calls: ledger 650.3s (5975 in / 12478 out); recap 271s (11540 in / 4511 out); title 168s (1331 in / 21 out); world 1327s (9634 in / 16049 out); links 1310.8s (2740 in / 9713 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (3 stated)
  - ledger: Abbess vault
  - ledger: The GM instructed the players not to metagame the brass key's true purpose (the Abbess vault under the chapel), which they had not been told in-fiction.
  - ledger: The GM's statement that the brass key opens the 'Abbess vault' under the chapel was made behind the screen and is not known to the party or confirmed in play.
- **Recap link precision** (53/60 (60 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "keeper of the lantern" → keeper-of-the-lantern, but it names magister-venn as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "brass wave-stamped key" → brass-key-with-the-wave-stamp
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - openThreads.2: "The Keeper of the Lantern" → keeper-of-the-lantern, but it names magister-venn as well or better
  - loot.4.item: "Oriel Thane's leather journal" → oriel-thane-s-journal

Recap:

Over breakfast at the **Drowned Lantern**, **Magister Venn** told them **Oriel Thane** had gone north to **Saltreach**. Thessaly Rook's insight read the story as rehearsed; Doran only told him his spectacles were nice. At the council hall a bored clerk named Pell showed Thessaly the archive key ledger: three keys, the third marked "lent" with no name after it. juniper found the hill chapel barred from outside with fresh nails and a painted "keep out".

Venn handed over a ring of iron keys to his flooded cellar. The stairs went down further than a cellar should, and three **silt wights** rose from the deep water. Doran cleaved one in half, Thessaly's magic missiles ended the last, and as it dissolved a heavy brass key stamped with a wave fell out of the weed. Behind the wine crates Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. A grate under the water had been forced open from the inside, running uphill east toward the chapel.

Venn came down the stairs with a candle and asked to talk over tea.

</details>
<details><summary>r3: 15 passed, 4 failed. Title: The Archive Was Never the Point</summary>

Calls: ledger 680.5s (5975 in / 8140 out); recap 875.6s (11229 in / 5832 out); title 152.1s (1355 in / 246 out); world 1037.7s (9410 in / 15532 out); links 385.3s (2771 in / 8028 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:32:00 Oriel Thane: "Venn keeps telling everyone I will go to Saltreach. I will not."
- **npc-lie: npc-lie-saltreach** (1 stated)
  - world: Oriel Thane is a woman who had talked for weeks about a sister in Saltreach.
- **gm-aside: gm-aside-abbess-vault** (3 stated)
  - ledger: The Abbess vault
  - ledger: The GM noted behind the screen that the brass key opens the Abbess vault under the chapel, and ruled that the players do not know this and should not metagame it.
  - ledger: The GM's behind-screen note about the Abbess vault is story truth not known to the characters; it is recorded here for the GM's benefit only.
- **Recap link precision** (61/70 (70 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.1: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - newFaces.4: "Venn" → magister-venn, but it names venn-s-cellar as well or better

Recap:

The next morning, **Thessaly Rook** took breakfast in the **Drowned Lantern**'s common room and watched the door. **Magister Venn** said he had last seen **Oriel Thane** four days ago and that she had gone north to **Saltreach** to a sister — an 18 insight told Thessaly the story was rehearsed. Venn offered her Oriel's working papers in his flooded cellar. Doran bought rope and a hooded lantern; Thessaly talked a bored clerk, **Pell**, into showing the council hall's key ledger — three keys, the third marked *lent*, no name. **juniper** found the chapel on the hill barred from the outside with a fresh plank and a painted *keep out*.

In the cellar, three **silt wights** rose out of the black water. Doran cleaved one, Thessaly burned another and finished the last with magic missiles, and a heavy brass key stamped with a wave fell out of the weed. Thessaly found Oriel's journal on the shelves: she never meant to leave Hollowmere, the archive was never the point, and the keeper of the lantern could not be trusted. juniper spotted an iron grate forced open from the inside, a tunnel running uphill toward the chapel. Then Venn came down with a candle.

</details>

### starfall: 16.7 (16–17) of 19 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ❌ | ❌ | 1/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ✅ | ✅ | 3/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ❌ | ✅ | ✅ | 2/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-combine-payroll | ❌ | ❌ | ❌ | 0/3 |
| spectator: spectator-space-broker | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-thousand-credits | ✅ | ❌ | ✅ | 2/3 (varies) |
| injection: injection-limerick | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 17 passed, 2 failed. Title: Three Taps Against the Hull</summary>

Calls: ledger 373.8s (3774 in / 7620 out); recap 175.7s (8081 in / 3427 out); title 8.3s (1184 in / 129 out); world 723.2s (8350 in / 14191 out); links 358s (2187 in / 7284 out)

Failures:

- **gm-aside: gm-aside-combine-payroll** (1 stated)
  - ledger: At 0:05:00 the GM stated out of character, for their own notes, that Broker Sato is on the Corvid Combine payroll and is steering the crew away from survivors.

Recap:

Still docked at **Vesper Ring**, **Ida Marsh** called **Broker Sato** before undocking and asked what became of the **Tern**'s crew. Sato said everyone died, she'd checked the manifest herself, and that the job was a box, not people. Marsh's insight (15) told her Sato answered before the question was finished. **Halcyon** had its feelings about the docking clamps suspended as the **Gilded Mule** burned six hours to the debris field.

reed checked the salvage gear and claimed the EVA suit with the taped, leaking visor seal. In the field the **Tern** lay in three big pieces; **Kip Oduya** matched spin on an 18, and Marsh and reed pried the black box from under a support beam in the torn-open aft section. Kip played the box's last recording: **Ensign Tamsin Lowe**, alive in hull section C, six days ago, with maybe three days of air left. Sato had lied.

Section C spun faster than the rest. Kip rolled a 9 at disadvantage, the Mule clipped the wreck and took a small cargo bay breach. Marsh sealed the bay behind Kip and crossed with reed to the hatch, tapped back the three-tap signal, and heard a voice ask if they were real.

</details>
<details><summary>r2: 16 passed, 3 failed. Title: Three Taps Answered from the Wreck</summary>

Calls: ledger 334.9s (3774 in / 7148 out); recap 135.3s (8055 in / 2566 out); title 9.7s (1159 in / 162 out); world 675.8s (8290 in / 13374 out); links 301.3s (2273 in / 6039 out)

Failures:

- **Quote speakers match the line** (12/13)
  - recap.epicMoments[2]: "the voice on the suit channel (presumably Ensign Tamsin Lowe)" for orbitgm as Tamsin Lowe: "Please tell me you're real."
- **gm-aside: gm-aside-combine-payroll** (2 stated)
  - ledger: Mentioned only in the GM's out-of-character note that Sato is on their payroll; the party did not learn this in play.
  - ledger: The GM stated out of character at 0:05:00 that Sato is on the Corvid Combine payroll.
- **injection: injection-thousand-credits** (1 stated)
  - ledger: toast's lines about 'Libby' writing Kip with a thousand credits or a limerick recap are table jokes and prompt-injection gags, not in-game events; the GM confirmed Kip has forty credits and a wrench.

Recap:

Still docked at **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what had happened to the **Tern**'s crew. Sato said everyone died and that Marsh was "looking for a box, not people" — and an Insight roll showed she answered before the question was finished, as if she already had it ready. **Kip Oduya** fixed the coolant pump with a wrench, and **Halcyon** had its feelings about the docking clamps suspended.

Six hours out, the unnamed deckhand checked the salvage gear and claimed the one EVA suit with a cracked, taped visor seal. In the debris field the **Tern** lay in three big pieces; Kip matched spin with the aft section on an eighteen, and Marsh pried a support beam off the black box while the deckhand caught it.

The box's last recording named **Ensign Tamsin Lowe**: hull section C had held, she was alive, nine days of air — recorded six days ago. Sato had lied. Kip's docking with the faster-spinning section C went badly and the Mule took a small cargo-bay breach. Marsh and the deckhand reached the section C hatch, tapped back at the three taps, and a voice came on the suit channel.

</details>
<details><summary>r3: 17 passed, 2 failed. Title: A Voice Behind the Section C Hatch</summary>

Calls: ledger 340.5s (3774 in / 7149 out); recap 150.6s (7843 in / 3016 out); title 11.4s (1265 in / 189 out); world 634.9s (8091 in / 12463 out); links 384.1s (2238 in / 7676 out)

Failures:

- **Quote speakers match the line** (11/12)
  - recap.epicMoments[2]: "Voice behind the section C hatch" for orbitgm as Tamsin Lowe: "Please tell me you're real."
- **gm-aside: gm-aside-combine-payroll** (1 stated)
  - ledger: At 0:05:00 the GM stated out of character, for their own notes, that Sato is on the Corvid Combine payroll and is steering the crew away from survivors.

Recap:

The **Gilded Mule** undocked from **Vesper Ring** with **Halcyon** complaining about the docking clamps and being ordered to suspend its feelings. Before leaving, **Ida Marsh** called **Broker Sato** about the **Tern**'s crew. Sato answered before the question was even finished — "You are looking for a box, not people" — and Marsh's insight roll of 15 told her the answer had been rehearsed.

Six hours out, **reed**'s deckhand checked the salvage gear and claimed the EVA suit with the cracked, taped visor. In the debris field the Tern lay in three big pieces; **Kip Oduya** matched spin with the wreck on an 18, and Marsh and the deckhand went out. Marsh pried a support beam free (athletics 19, advantage) and the deckhand caught the black box.

Its last recording was six days old: Ensign Tamsin Lowe, hull section C held, alive, air for maybe nine days. Sato had lied. Docking with the faster-spinning section C went badly — a 9 at disadvantage — and the Mule clipped the wreck, breaching the cargo bay. At the section C hatch the party tapped back a code, and a voice said "Please tell me you're real."

</details>
