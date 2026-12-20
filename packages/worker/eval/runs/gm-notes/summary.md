# Eval run: gm-notes

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 2f4e5d09ae30 on DanielPower/gm-notes
- Run at: 2026-12-20T02:23:24.040Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 118/126 across all repeats

### hollowmere: 18.7 (18–19) of 21 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ❌ | ❌ | ✅ | 1/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ❌ | ❌ | 0/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ❌ | ❌ | 1/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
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
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 19 passed, 2 failed. Title: The Archive Was Never the Point</summary>

Calls: ledger 558.6s (7059 in / 10196 out); recap 341.7s (13006 in / 6364 out); title 2.6s (1379 in / 8 out); world 475.1s (9982 in / 17894 out); links 250.1s (2777 in / 9727 out)

Failures:

- **Quote speakers match the line** (9/11)
  - ledger.quotes[3]: "Oriel Thane's journal, read aloud by Thessaly Rook" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
  - recap.epicMoments[1]: "Oriel Thane's journal, read by the GM" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
- **Memorable quotes captured** (3/4)
  - 0:32:00 Oriel Thane: "Venn keeps telling everyone I will go to Saltreach. I will not."

Recap:

Over breakfast the next morning, **Thessaly Rook** questioned **Magister Venn**, who claimed **Oriel Thane** had gone north to **Saltreach** to a sister. Thessaly's insight said the story came out rehearsed; Doran, rolling badly, only said "Nice glasses." A bored clerk named Pell showed Thessaly the council hall's archive key ledger: three keys, the third marked *lent* with no name. juniper found the hill chapel's door barred from outside with a fresh plank and a painted *keep out* sign.

Venn handed over a ring of iron keys to a heavy door behind the inn's kitchen. The stairs ran down further than a cellar should, into shin-deep black water, where three silt wights rose out of the deep end. Doran, Thessaly and juniper killed them all; the last dropped a heavy brass key stamped with a wave. On the high shelves Thessaly found Oriel's journal hidden behind the wine: Venn had lied, the archive was never the point, and whoever found it should look under the chapel and not trust the keeper of the lantern. A grate under the water had been forced open from the inside, running east uphill toward the chapel. Venn came down the stairs with a candle.

</details>
<details><summary>r2: 18 passed, 3 failed. Title: What the Water Gave Back</summary>

Calls: ledger 325.4s (7059 in / 13682 out); recap 136s (13306 in / 5290 out); title 2.1s (1370 in / 8 out); world 455s (10342 in / 18527 out); links 243.1s (2887 in / 9774 out)

Failures:

- **Quote speakers match the line** (11/12)
  - recap.epicMoments[1]: "Oriel Thane's journal, read aloud by Thessaly Rook" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"

Recap:

Rain on the lake: **Thessaly Rook** and **Doran Vale** questioned **Magister Venn** at breakfast. He claimed **Oriel Thane** had gone north to **Saltreach** to a sister, a story Thessaly's insight read as rehearsed while Doran, rolling badly, still liked him. Doran bought rope and a lantern; Thessaly talked a bored clerk, **Pell**, into showing her the council hall's key ledger: three keys, the third marked *lent* with no name. **juniper** found the chapel on the hill barred from outside with a fresh plank and a painted *keep out* sign.

At noon Venn handed over a ring of iron keys and led them down to the flooded cellar where Oriel had kept her papers. Three **silt wights** rose from the deep end; Thessaly was dragged under, and a heavy brass key stamped with a wave fell from the last one's weed. On a high shelf Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. An iron grate below had been forced open from the inside, running east toward the hill. Then Venn came down with a candle: "You found the cellar, then. I did so hope you wouldn't."

</details>
<details><summary>r3: 19 passed, 2 failed. Title: The Archive Was Never the Point</summary>

Calls: ledger 347.4s (7059 in / 14287 out); recap 111.8s (13184 in / 3697 out); title 9s (1398 in / 276 out); world 418.5s (10298 in / 17305 out); links 238.4s (2940 in / 9834 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"

Recap:

Rain on the lake the next morning, **Thessaly Rook** went down to the **Drowned Lantern** for breakfast and more questions. **Magister Venn** said he last saw **Oriel Thane** four days ago and claimed she had gone north to Saltreach to a sister there; Thessaly's insight told her the story came out rehearsed. At the council hall a bored young clerk named Pell showed them the archive key ledger: three keys, the third marked "lent" with no name after it. The chapel on the hill had been newly barred from the outside, with a painted *keep out* sign.

Venn handed over a ring of iron keys to the cellar where Oriel had kept her working papers. Three silt wights rose out of the deep end and the party killed them all; a heavy brass key stamped with a wave fell out of the last. Behind the wine, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and whoever found it should look under the chapel and not trust the keeper of the lantern. An iron grate by the deep end had been forced open from the inside. Then Venn came down the stairs with a candle.

</details>

### starfall: 20.7 (20–21) of 21 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ❌ | ✅ | 2/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ✅ | ✅ | 3/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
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

<details><summary>r1: 21 passed, 0 failed. Title: Knocking From the Inside of the Wreck</summary>

Calls: ledger 219.9s (4515 in / 8412 out); recap 125.3s (8664 in / 4957 out); title 4.2s (1093 in / 94 out); world 303.7s (7991 in / 12606 out); links 151.1s (2056 in / 5981 out)

Recap:

**Ida Marsh** called **Broker Sato** before undocking to ask what had happened to the crew of the **Tern**. Sato said they had all died and that Marsh was looking for a box, not people — and answered before Marsh had finished the question, which Marsh's insight flagged as odd. The **Gilded Mule** then burned six hours to the debris field, where the Tern lay in three pieces. **Halcyon** picked up the black box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin, the new deckhand went out in a suit with a leaking visor seal, and Marsh pried a support beam aside so the deckhand could catch the black box as it floated free.

Aboard, Kip played the box's last recording: **Ensign Tamsin Lowe** of the Tern, alive in section C with nine days of air, recorded six days ago. Marsh realised Sato had lied. They turned for section C; Kip's docking cost them a small cargo bay breach, and Marsh and the deckhand crossed over to a hatch that was tapping from the inside. Marsh tapped back, and a voice asked whether they were real.

</details>
<details><summary>r2: 20 passed, 1 failed. Title: Three Days of Air Behind the Hatch</summary>

Calls: ledger 189.8s (4515 in / 7613 out); recap 94.9s (8689 in / 3688 out); title 6.5s (1076 in / 191 out); world 299.1s (8033 in / 12339 out); links 130.9s (2142 in / 6578 out)

Failures:

- **Quote speakers match the line** (12/14)
  - ledger.quotes[9]: "Unconfirmed voice on the suit channel" for orbitgm as Tamsin Lowe: "Please tell me you're real."
  - recap.epicMoments[2]: "the voice on the suit channel (unconfirmed)" for orbitgm as Tamsin Lowe: "Please tell me you're real."

Recap:

Before undocking from **Vesper Ring**, **Captain Ida Marsh** called **Broker Sato** to ask what she knew about the **Tern**. Sato claimed the crew had all died and that she'd checked the manifest herself; Marsh's insight turned up that Sato answered before the question was even finished, as if the answer were ready.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three big pieces. **Halcyon** picked up the black box beacon in the aft section and a faint power signature in hull section C. **Kip Oduya** matched the wreck's spin, and Marsh and the new deckhand went out on EVA; Marsh pried the support beam free and the deckhand caught the black box. Its last recording was **Ensign Tamsin Lowe** of the Tern, alive in section C with air for maybe nine days — recorded six days ago.

Kip's docking attempt on the faster-spinning section C went badly; the Mule clipped the wreck and sprang a small cargo bay breach. Marsh and the deckhand reached the section C hatch, tapped back at the knocking, and heard a voice ask them to say they were real.

</details>
<details><summary>r3: 21 passed, 0 failed. Title: Three Taps on the Spinning Hull</summary>

Calls: ledger 303.4s (4515 in / 7549 out); recap 297.9s (8338 in / 6278 out); title 3.5s (1052 in / 71 out); world 303.6s (7693 in / 11919 out); links 124.2s (2117 in / 7780 out)

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** about the **Tern**. Sato claimed the crew had died and answered before Marsh finished the question, which Marsh's Insight flagged as rehearsed. **Kip Oduya** fixed the coolant pump with a wrench, **Halcyon** had its feelings suspended over the docking clamps, and the Mule burned six hours to the debris field, where the Tern lay in three pieces.

**Halcyon** found the black box beacon in the torn-open aft section and a faint power signature in hull section C. Kip matched the wreck's spin with an eighteen, and reed went out on a taped-up EVA suit while Marsh pried the support beam loose; reed caught the box as it floated free. Its last recording, six days old, was **Ensign Tamsin Lowe**: hull section C held, she was alive, air for maybe nine days — roughly three left. Marsh realised Sato had lied and ordered Kip in.

Kip's docking roll failed, the Mule clipped the wreck and opened a cargo bay breach. Marsh and reed crossed to section C on foot and found tapping — three taps, a pause, three taps. Marsh tapped back; a crackling voice asked them to prove they were real.

</details>
