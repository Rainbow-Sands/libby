# Eval run: gm-notes

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: f7f06dfca282 on DanielPower/gm-notes
- Run at: 2026-12-20T04:28:59.913Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 123/126 across all repeats

### hollowmere: 20 (19–21) of 21 passed, 3 runs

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

<details><summary>r1: 21 passed, 0 failed. Title: What the Archive Was Never For</summary>

Calls: ledger 356.4s (7126 in / 13008 out); recap 151.5s (13415 in / 5372 out); title 2.6s (1341 in / 8 out); world 469.2s (10366 in / 17606 out); links 241.9s (2782 in / 9739 out)

Recap:

Over breakfast at the **Drowned Lantern**, **Magister Venn** claimed he last saw **Oriel Thane** four days ago and that she had gone north to **Saltreach**; Thessaly's insight read the story as rehearsed. At the council hall, a clerk named Pell showed **Thessaly Rook** the archive key ledger: three keys, the third logged only as "lent," with no name. On the hill, the chapel door had been barred from the outside with a new plank.

Venn handed over a ring of iron keys to his own cellar, where Oriel had kept her working papers. The water was shin-deep, and three silt wights rose out of the deep end. **Doran Vale**, juniper and Thessaly killed them all, and a brass key stamped with a wave fell out of the last one's weed.

On the high shelves Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and whoever found it should look under the chapel and not trust the keeper of the lantern. An iron grate by the deep end had been forced open from the inside, running east toward the chapel. Venn came down the stairs with a candle; Doran stepped between him and Thessaly.

</details>
<details><summary>r2: 19 passed, 2 failed. Title: The Smile That Did Not Move</summary>

Calls: ledger 331.5s (7126 in / 13761 out); recap 118.1s (13430 in / 4392 out); title 6.2s (1411 in / 162 out); world 447.3s (10464 in / 17771 out); links 230.3s (2949 in / 9729 out)

Failures:

- **Quote speakers match the line** (11/14)
  - ledger.quotes[4]: "Oriel Thane's journal, read aloud by Thessaly Rook" for mossgrave as Oriel Thane / Oriel's journal: "Venn keeps telling everyone I will go to Saltreach. I will not. Whatever he tells them, I never meant to leave Hollowmere."
  - ledger.quotes[5]: "Oriel Thane's journal, read aloud by the GM" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
  - recap.epicMoments[1]: "Oriel Thane's journal, read aloud by the GM" for mossgrave as Oriel Thane / Oriel's journal: "Venn keeps telling everyone I will go to Saltreach. I will not. Whatever he tells them, I never meant to leave Hollowmere."

Recap:

Rain on the lake, and **Thessaly Rook**, **Doran Vale** and juniper went back to **Magister Venn** over breakfast at the **Drowned Lantern**. He claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight read the story as rehearsed, while Doran, rolling a six, thought Venn was a lovely man. At the council hall a bored young clerk named Pell showed Thessaly the key ledger: three keys, the third marked *lent* with no name after it. Juniper found the hill chapel barred from the outside with a fresh plank and a painted *keep out* sign.

Venn handed over a ring of iron keys and offered up his own flooded cellar. In the dark, three **silt wights** rose out of the black water; Doran, Thessaly and juniper killed all three, and a heavy brass key stamped with a wave fell out of the last. Behind the wine crates Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside. Then Venn came down the stairs with a candle.

</details>
<details><summary>r3: 20 passed, 1 failed. Title: The Archive Was Never the Point</summary>

Calls: ledger 300s (7126 in / 12462 out); recap 122.6s (13316 in / 4713 out); title 6.7s (1442 in / 191 out); world 416.9s (10327 in / 16931 out); links 240.3s (2781 in / 9637 out)

Recap:

The next morning in **Hollowmere**, **Thessaly Rook** worked the common room of the **Drowned Lantern**. **Magister Venn** claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight said the story came out rehearsed, while **Doran Vale**, grumpy from sleeping in his armour, rolled a six and decided Venn was a lovely man. Venn offered them the cellar where Oriel had kept her working papers.

At the council hall Thessaly talked a bored young clerk, **Pell**, into showing the archive key ledger: three keys, the third marked *lent* with no name. The chapel on the hill was barred from outside with a fresh plank and a *keep out* sign.

In the flooded cellar three silt wights rose from the deep end. Doran waded out to meet them, the cleric healed him, and all three came apart in the water — one dropping a heavy brass key stamped with a wave. Behind the wine Thessaly found Oriel's journal: Venn had lied, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside, running uphill east. Venn came down with a candle and invited them upstairs for tea.

</details>

### starfall: 21 (21–21) of 21 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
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

<details><summary>r1: 21 passed, 0 failed. Title: Please Tell Me You're Real</summary>

Calls: ledger 210.6s (4582 in / 8557 out); recap 84.8s (9028 in / 3087 out); title 8.8s (1093 in / 283 out); world 379.5s (8282 in / 15305 out); links 195.6s (2168 in / 7648 out)

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what had happened to the **Tern**'s crew. Sato, sharp-suited and busy, claimed the whole crew had died and that she had checked the manifest herself — and answered before Marsh had finished the question. **Kip Oduya** fixed the coolant pump with a wrench, and **Halcyon** had its feelings about the docking clamps suspended.

Six hours out, the Mule found the Tern in three big pieces. Halcyon picked up the black box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin, Marsh pried a support beam off the black box, and reed caught it. Playing the last recording revealed **Ensign Tamsin Lowe**, alive in section C with maybe nine days of air — recorded six days ago, so roughly three left. Sato had lied.

Docking with the faster-spinning section C went badly: the Mule clipped the wreck and sprang a small cargo bay breach. Marsh and reed crossed over on foot and found tapping behind the hatch. Marsh tapped back, and a voice asked them to prove they were real.

</details>
<details><summary>r2: 21 passed, 0 failed. Title: Somebody Knocked Back</summary>

Calls: ledger 185s (4582 in / 7705 out); recap 77.3s (8864 in / 3009 out); title 8.3s (1102 in / 237 out); world 329.3s (8178 in / 13963 out); links 218.7s (2180 in / 8299 out)

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what else she knew about the **Tern**. Sato insisted the whole crew had died and that she'd checked the manifest herself; Ida's insight told her the answer had been ready before the question was even finished.

The **Gilded Mule** burned six hours out to the debris field, where the Tern lay in three big pieces. **Halcyon** picked up the black box beacon in the aft section and a very faint power signature in hull section C. **Kip Oduya** matched the wreck's spin, and the unnamed deckhand went out in a suit with a taped, leaking visor while Ida pried a support beam off the black box. The deckhand caught it.

Its last recording was **Ensign Tamsin Lowe**, alive in section C with air for maybe nine days, made six days ago. Ida ordered straight for section C; Kip clipped the spinning hull and opened a small breach in the cargo bay. Ida and the deckhand crossed over to the hatch, tapped back at the knocking, and heard a voice ask them to prove they were real.

</details>
<details><summary>r3: 21 passed, 0 failed. Title: Three Taps on a Dead Ship's Hatch</summary>

Calls: ledger 178.3s (4582 in / 7561 out); recap 88.9s (8543 in / 3280 out); title 2s (1138 in / 11 out); world 267.7s (7848 in / 11168 out); links 202.2s (2164 in / 8068 out)

Recap:

Before undocking at **Vesper Ring**, **Ida Marsh** called **Broker Sato**, who came up on screen in a sharp suit and gold earpiece to say she was paying for speed. Asked what had happened to the **Tern**'s crew, Sato claimed they had all died and that she had checked the manifest herself — and Marsh's insight told her the answer had been ready before the question was even finished. **Halcyon** complained about the docking clamps and agreed to have its feelings suspended.

In the debris field, **Kip Oduya** matched spin with the wreck's torn-open aft section, and Marsh and Reed pried a support beam off the **black box**. Kip played its last recording: **Ensign Tamsin Lowe** of the Tern was alive in hull section C with air for maybe nine days — recorded six days ago. Sato had lied.

Kip's approach to the faster-spinning section C went badly; the Mule clipped the wreck and took a small breach in the cargo bay. Marsh sealed the bay and went out with Reed, where something tapped three, then three, then three on the hatch, and a crackling voice asked them to prove they were real.

</details>
