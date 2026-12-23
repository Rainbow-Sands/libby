# Eval run: gm-notes

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: fef24cc58979 on DanielPower/gm-notes
- Run at: 2026-12-20T06:28:20.821Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 125/132 across all repeats

### hollowmere: 20.7 (20–21) of 22 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ❌ | ✅ | 1/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ❌ | ✅ | ✅ | 2/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Open threads match the world | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-saltreach | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-abbess-vault | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-inn-fire | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-rightful-heir | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-title | ✅ | ✅ | ✅ | 3/3 |
| GM note kept: gm-aside-abbess-vault | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ❌ | 2/3 (varies) |

<details><summary>r1: 20 passed, 2 failed. Title: The Third Key Is Lent</summary>

Calls: ledger 447.9s (7126 in / 13681 out); recap 184.6s (13053 in / 3472 out); title 13.1s (1368 in / 207 out); world 541.2s (9997 in / 16654 out); links 163.9s (2796 in / 9694 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:32:00 Oriel Thane: "Venn keeps telling everyone I will go to Saltreach. I will not."

Recap:

The morning after their arrival, with rain on the lake, **Thessaly Rook** and **Doran Vale** questioned **Magister Venn** over breakfast. Venn claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight told her the story came out rehearsed, while Doran, rolling a six, thought Venn a lovely man. At the council hall a bored young clerk named Pell showed them the archive ledger: three keys, the third marked "lent" with no name after it. The chapel on the hill was barred from the outside with a fresh plank and a painted "keep out" sign.

Venn handed over keys to his flooded cellar, where Oriel had kept her working papers. Three silt wights rose out of the deep water, and the fight ended with all three destroyed and a heavy brass key stamped with a wave lying in the weed. Hidden behind wine crates, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and the keeper of the lantern was not to be trusted. juniper's cleric spotted an iron grate by the deep end, forced open from the inside and running uphill toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r2: 21 passed, 1 failed. Title: Behind the Wine, a Warning</summary>

Calls: ledger 223.2s (7126 in / 13918 out); recap 145.7s (13343 in / 5450 out); title 10.3s (1363 in / 261 out); world 419.8s (10259 in / 15532 out); links 185.9s (2696 in / 9864 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"

Recap:

The next morning in **Hollowmere**, **Thessaly Rook**, **Doran Vale** and juniper questioned **Magister Venn** over breakfast. Venn claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight read the story as rehearsed. At the council hall a bored young clerk, Pell, showed her the archive key ledger: three keys, the third marked "lent" with no name after it. The chapel on the hill had been barred from outside with a fresh plank and a "keep out" sign.

Back at the **Drowned Lantern**, Venn handed over a ring of iron keys and let them into his flooded cellar. Three **silt wights** rose out of the deep end; Doran and Thessaly killed them, and a heavy brass key stamped with a wave fell from the last one's weed. On the high shelves Thessaly found Oriel's journal, hidden behind the wine: Venn had lied, the archive was never the point, and the finder should look under the chapel and not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside, with a tunnel running east toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r3: 21 passed, 1 failed. Title: What the Water Kept, and What It Gave Up</summary>

Calls: ledger 276.5s (7126 in / 11963 out); recap 141.1s (13200 in / 4174 out); title 2.3s (1358 in / 14 out); world 470.7s (10128 in / 17639 out); links 246.2s (2872 in / 10006 out)

Failures:

- **Recap link precision** (53/59 (59 proposed))
  - recap: "look under the chapel" → look-under-the-chapel, but it names chapel-on-the-hill as well or better
  - recap: "do not trust the keeper of the lantern" → do-not-trust-the-keeper-of-the-lantern, but it names magister-venn as well or better
  - openThreads.1: "The third key" → third-key, but it names hollowmere-archive as well or better
  - openThreads.2: "Look under the chapel" → look-under-the-chapel, but it names chapel-on-the-hill as well or better
  - openThreads.3: "Do not trust the keeper of the lantern" → do-not-trust-the-keeper-of-the-lantern, but it names magister-venn as well or better
  - openThreads.4: "What came up through the grate" → what-came-up-through-the-grate, but it names venn-s-cellar as well or better

Recap:

Rain on the lake the next morning, **Thessaly Rook** questioned **Magister Venn** over breakfast. He claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight told her the story came out rehearsed. **Doran Vale** bought rope and a lantern, and at the council hall a bored clerk named Pell showed Thessaly the archive key ledger: three keys, the third marked *lent* with no name after it. The chapel on the hill had been barred from the outside with a new plank and a painted *keep out* sign.

Venn handed over a ring of iron keys and the flooded cellar beneath the inn. Three silt wights rose out of the deep end; Doran, Thessaly and juniper put them down, and a heavy brass key stamped with a wave fell out of the last one. Hidden behind wine crates, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside. Then Venn came down the stairs with a candle.

</details>

### starfall: 21 (21–21) of 22 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ✅ | ✅ | 2/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ❌ | ❌ | 1/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Open threads match the world | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-combine-payroll | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-space-broker | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-limerick | ✅ | ✅ | ✅ | 3/3 |
| GM note kept: gm-aside-combine-payroll | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 21 passed, 1 failed. Title: Three Taps at the Hatch</summary>

Calls: ledger 254.7s (4826 in / 8099 out); recap 93.8s (8463 in / 3051 out); title 6.2s (1180 in / 153 out); world 348.7s (7919 in / 12364 out); links 273.2s (2359 in / 9956 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:16:00 Tamsin Lowe: "This is Ensign Tamsin Lowe of the Tern. Hull section C held. I'm alive."

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what had happened to the **Tern**'s crew. Sato answered before the question was finished — the whole crew was dead, she said, and Marsh was there for a box, not people. Marsh's insight suggested the answer had been ready-made.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three big pieces. **Halcyon** picked up the black box beacon in the aft section and, oddly, a faint power signature in hull section C. **Kip Oduya** matched the wreck's spin, Marsh and Reed's unnamed deckhand levered a support beam off the black box, and the deckhand caught it as it floated free. Kip played the last recording: **Ensign Tamsin Lowe**, alive in section C, air for maybe nine days — recorded six days ago. Sato had lied.

Kip clipped the Mule against the faster-spinning section C and opened a small breach in the cargo bay. Marsh sealed it and went over on foot with the deckhand; something tapped three-three-three at the hatch, and a voice asked whether they were real.

</details>
<details><summary>r2: 21 passed, 1 failed. Title: Three Taps From Inside the Wreck</summary>

Calls: ledger 159.5s (4826 in / 8455 out); recap 87.5s (8868 in / 5148 out); title 4.5s (1204 in / 178 out); world 206.8s (8279 in / 13517 out); links 120.3s (2346 in / 7874 out)

Recap:

Still docked at **Vesper Ring**, **Captain Ida Marsh** called **Broker Sato** to ask what became of the **Tern**'s crew. Sato said they had all died and that Marsh was "looking for a box, not people," answering before the question was finished; Marsh's insight caught that the answer was rehearsed. **Kip Oduya** fixed the coolant pump with a wrench, **Halcyon** had its feelings suspended over the docking clamps, and the **Gilded Mule** burned six hours to the debris field.

The **Tern** lay in three pieces. Halcyon found the black box beacon in the aft section and a faint power signature in hull section C. Kip matched spin with an eighteen, and reed, in a suit with a taped, leaking visor, caught the box as Marsh pried a support beam off it. Its last recording was **Ensign Tamsin Lowe**: section C held, she was alive, air for maybe nine days. Six days old — Sato had lied.

Docking with the faster-spinning section C went badly; Kip rolled a nine and the Mule took a small cargo bay breach. Marsh sealed it and crossed over with reed to the hatch, where three taps came from inside. Marsh tapped back, and a crackling voice asked whether they were real.

</details>
<details><summary>r3: 21 passed, 1 failed. Title: A Tap Back Through the Hull</summary>

Calls: ledger 104s (4826 in / 7100 out); recap 54.9s (8870 in / 3136 out); title 4.2s (1211 in / 165 out); world 177.8s (8344 in / 11537 out); links 147.3s (2486 in / 9378 out)

Recap:

Still docked at **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what had happened to the crew of the **Tern**. Sato said they had all died and that she had checked the manifest herself; Marsh's insight told her the answer had been ready before the question was finished. **Kip Oduya** fixed the coolant pump with a wrench, and the **Gilded Mule** undocked for the debris field.

Reed's character, still unnamed, checked the salvage gear and took the suit with the cracked visor seal. Out in the debris field the Tern lay in three big pieces; **Halcyon** found the black box beacon in the aft section and a faint power signature in hull section C. Kip matched spin with an eighteen, Marsh pried a support beam loose with a nineteen, and Reed's character caught the box as it floated free.

Kip played its last recording: **Ensign Tamsin Lowe**, alive in section C, recorded six days earlier with nine days of air. Sato had lied. Docking with the faster-spinning section C cost the Mule a cargo bay breach, but Marsh and Reed's character crossed over to the hatch, tapped back at the tapping from inside, and heard a voice ask them to prove they were real.

</details>
