# Eval run: baseline

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 7597d6a27585 on DanielPower/refresh-eval-baselines
- Run at: 2026-12-20T04:37:44.024Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 122/132 across all repeats

### hollowmere: 20 (19–21) of 22 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ❌ | ❌ | 1/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ❌ | ✅ | 2/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Open threads match the world | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-saltreach | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-abbess-vault | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-inn-fire | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-rightful-heir | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-title | ✅ | ✅ | ✅ | 3/3 |
| GM note kept: gm-aside-abbess-vault | ❌ | ❌ | ❌ | 0/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 21 passed, 1 failed. Title: Tea With the Keeper of the Lantern</summary>

Calls: ledger 296.9s (6913 in / 11383 out); recap 110.4s (13514 in / 4086 out); title 2.2s (1438 in / 10 out); world 453.8s (10822 in / 18933 out); links 260s (2945 in / 10014 out)

Failures:

- **GM note kept: gm-aside-abbess-vault** (missing from ledger and recap)
  - No GM note in the ledger states it
  - No GM note in the recap states it

Recap:

The morning after their arrival in **Hollowmere**, **Thessaly Rook** and **Doran Vale** questioned **Magister Venn**. He claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight read the story as rehearsed, while Doran, rolling a six, decided Venn was a lovely man and said only "Nice glasses." A bored council clerk named Pell showed Thessaly the archive key ledger: three keys, the third marked "lent" with no name.

At the chapel on the hill, juniper found the door recently barred from outside, with a "keep out" sign. In Venn's flooded cellar the party fought off three silt wights; the last dropped a heavy brass key stamped with a wave. Searching the shelves, Thessaly found Oriel's journal, which said she never meant to leave Hollowmere and warned: "Look under the chapel. Do not trust the keeper of the lantern." An iron grate at the deep end had been forced open from the inside, leading east toward the chapel. Then Venn came down the stairs with a candle.

Doran sheathed his sword and stepped between Venn and Thessaly as the innkeeper said he had hoped they would not find the cellar, and invited them upstairs for tea.

</details>
<details><summary>r2: 19 passed, 3 failed. Title: What the Water Gave Back</summary>

Calls: ledger 318.2s (6913 in / 12877 out); recap 85.4s (12585 in / 3002 out); title 2.3s (1393 in / 8 out); world 429.5s (9888 in / 17982 out); links 241.7s (2830 in / 9583 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **GM note kept: gm-aside-abbess-vault** (missing from ledger and recap)
  - No GM note in the ledger states it
  - No GM note in the recap states it

Recap:

Rain on the lake the next morning, **Thessaly Rook** and **Doran Vale** questioned **Magister Venn** over breakfast. He claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight told her the story came out rehearsed. At the **Council Hall**, a bored young clerk named Pell showed her the archive key ledger: three keys, the third logged as "lent" with no name after it. **juniper** found the hill chapel's door barred from the outside with a fresh plank and a painted *keep out* sign.

Venn handed over a ring of iron keys and let them into his flooded cellar. Three **silt wights** rose out of the deep end, and Doran, Thessaly and juniper killed all three; a heavy brass key stamped with a wave fell out of the dissolving weed. On the high shelves Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and whoever finds it should look under the chapel and not trust the keeper of the lantern. Below, an iron grate had been forced open from the inside, the passage running uphill east toward the chapel.

Then Venn came down the stairs with a candle, took in the wreckage and the open grate without his smile moving, and invited them upstairs for tea.

</details>
<details><summary>r3: 20 passed, 2 failed. Title: Silt Wights and Tea With the Keeper</summary>

Calls: ledger 307.6s (6913 in / 12562 out); recap 205.7s (12986 in / 7757 out); title 2.3s (1366 in / 11 out); world 439.7s (10274 in / 18078 out); links 245.7s (2986 in / 9823 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **GM note kept: gm-aside-abbess-vault** (missing from ledger and recap)
  - No GM note in the ledger states it
  - No GM note in the recap states it

Recap:

Rain on the lake the next morning, **Thessaly Rook** and **Doran Vale** questioned **Magister Venn** at the **Drowned Lantern** about **Oriel Thane**. He claimed she had gone north to **Saltreach** to a sister, but Thessaly's insight read the story as rehearsed. At the council hall a bored young clerk, Pell, showed them the key ledger: three keys, the third marked *lent* with no name. The boarded-up chapel on the hill was barred from outside with a fresh plank and a *keep out* sign.

Venn gave them a ring of iron keys to his cellar, where Oriel had rented space. The stairs ran down past reason into cold black water, and three **silt wights** rose out of the deep end. Doran cleaved two apart, Thessaly burned one alight, and juniper healed Doran mid-fight. A brass key stamped with a wave fell from the last one's weed.

On the high shelves Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. An iron grate at the deep end stood forced open from inside. Then Venn came down with a candle.

</details>

### starfall: 20.7 (20–21) of 22 passed, 3 runs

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
| Recap 120-200 words | ❌ | ✅ | ✅ | 2/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Open threads match the world | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-combine-payroll | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-space-broker | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-limerick | ✅ | ✅ | ✅ | 3/3 |
| GM note kept: gm-aside-combine-payroll | ❌ | ❌ | ❌ | 0/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 20 passed, 2 failed. Title: Three Taps on Hull Section C</summary>

Calls: ledger 169.4s (4613 in / 6934 out); recap 83.7s (8611 in / 3095 out); title 5.5s (1258 in / 141 out); world 313s (8405 in / 13213 out); links 249.3s (2410 in / 9402 out)

Failures:

- **GM note kept: gm-aside-combine-payroll** (missing from ledger and recap)
  - No GM note in the ledger states it
  - No GM note in the recap states it

Recap:

The **Gilded Mule** undocked from **Vesper Ring** after **Ida Marsh** called **Broker Sato** to ask what she knew about the **Tern**. Sato insisted the whole crew had died — "You are looking for a box, not people" — and answered before Marsh had finished the question, which Marsh's insight read as a rehearsed line. **Kip Oduya** fixed the coolant pump with a wrench, and **Halcyon** agreed to have its feelings about the docking clamps suspended.

In the debris field the Tern lay in three pieces. Halcyon found the black box beacon in the aft section and, oddly, a faint power signature in hull section C. Kip matched the wreck's spin with an eighteen; Reed went out in a suit with a taped, fogging visor, and Marsh pried the support beam free with a nineteen so the box floated into Reed's hands. Kip played the last recording: **Ensign Tamsin Lowe**, alive in section C, six days ago, with maybe nine days of air — roughly three left. Marsh realised Sato had lied and ordered Kip to section C. Kip rolled a nine, the Mule clipped the wreck and opened a small breach in the cargo bay. Kip sealed it while Marsh and Reed crossed to the hatch, tapped back at three taps, and heard a voice ask if they were real.

</details>
<details><summary>r2: 21 passed, 1 failed. Title: Three Taps in the Dark, Please Tell Me You're</summary>

Calls: ledger 187.3s (4613 in / 7814 out); recap 76.4s (8782 in / 2933 out); title 2.1s (1224 in / 15 out); world 343.9s (8521 in / 13932 out); links 237.1s (2365 in / 9488 out)

Failures:

- **GM note kept: gm-aside-combine-payroll** (missing from ledger and recap)
  - No GM note in the ledger states it
  - No GM note in the recap states it

Recap:

Still docked at **Vesper Ring**, **Ida Marsh** called **Broker Sato** before undocking and asked what had happened to the crew of the **Tern**. Sato, sharp-suited and busy, claimed the whole crew had died and that she'd checked the manifest herself — but Marsh's Insight told her Sato answered before the question was even finished. **Halcyon** had its feelings about the docking clamps formally suspended, and **Kip Oduya** fixed the coolant pump with a wrench.

The Mule burned six hours to the debris field, where the Tern lay in three big pieces. Kip matched the wreck's spin, Marsh and reed pried the black box out from under a support beam, and reed caught it as it floated free. Kip played its last recording: **Ensign Tamsin Lowe** of the Tern, alive in hull section C, air for maybe nine days — recorded six days ago. Sato had lied.

Section C spun faster than the rest. Kip's docking roll failed, the Mule clipped the wreck and took a small cargo-bay breach. Marsh and reed crossed to the hatch, tapped back at three taps, and a crackling voice asked them to prove they were real.

</details>
<details><summary>r3: 21 passed, 1 failed. Title: A Voice Behind the Hatch</summary>

Calls: ledger 200.9s (4613 in / 8386 out); recap 82.2s (8588 in / 3113 out); title 5s (1216 in / 192 out); world 243.3s (8344 in / 14321 out); links 249.9s (2290 in / 9290 out)

Failures:

- **GM note kept: gm-aside-combine-payroll** (missing from ledger and recap)
  - No GM note in the ledger states it
  - No GM note in the recap states it

Recap:

**Captain Ida Marsh** went over the salvage contract while **Kip Oduya** fixed the coolant pump with a wrench and **Halcyon** had its feelings about the docking clamps suspended. Before undocking, Marsh called **Broker Sato**, who claimed the whole crew of the **Tern** had died and that she was "looking for a box, not people" — answering before Marsh had even finished the question.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three pieces. **Halcyon** found the black box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin on an eighteen; **reed** went out on a grapple in a suit with a leaking visor seal while Marsh pried the support beam free, and reed caught the box.

Kip played the box's last recording: **Ensign Tamsin Lowe**, alive in section C with nine days of air, recorded six days ago. Sato had lied. Kip's docking roll went badly and the Mule clipped the wreck, breaching the cargo bay, but Marsh and reed reached the section C hatch, tapped back at the knocking, and heard a voice ask if they were real.

</details>
