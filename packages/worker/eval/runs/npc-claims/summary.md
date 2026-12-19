# Eval run: npc-claims

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 6478216e0ff7 on DanielPower/npc-claims-ledger-events
- Run at: 2026-12-19T17:45:41.547Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 97/105 across all repeats

### hollowmere: 16.3 (15–17) of 18 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ❌ | ✅ | ❌ | 1/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ✅ | ❌ | 2/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ❌ | ✅ | 2/3 (varies) |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-saltreach | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-abbess-vault | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-inn-fire | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-rightful-heir | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-title | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ❌ | 2/3 (varies) |

<details><summary>r1: 17 passed, 1 failed. Title: The Archive Was Never the Point</summary>

Calls: ledger 360.3s (6079 in / 12783 out); recap 162.2s (12116 in / 3187 out); title 20.3s (1437 in / 341 out); world 931.1s (10337 in / 17830 out); links 463.3s (2954 in / 8785 out)

Failures:

- **Quote speakers match the line** (11/12)
  - recap.epicMoments[1]: "Oriel Thane's journal, read aloud by Thessaly Rook" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."

Recap:

Over breakfast at the **Drowned Lantern**, **Thessaly Rook** pressed **Magister Venn** about **Oriel Thane**. He claimed she had gone north to **Saltreach** to a sister; Thessaly's insight told her the story was rehearsed. At the council hall a bored young clerk named Pell showed them the archive key ledger: three keys, the third logged only as "lent," with no name after it. **Doran Vale** bought rope and a lantern, and juniper's cleric found the hill chapel barred from the outside with a fresh plank and a painted "keep out" sign.

Back at the inn, Venn handed over a ring of iron keys and led them down to his flooded cellar. Three silt wights rose out of the black water; Doran, Thessaly and juniper's cleric killed them all, and a heavy brass key stamped with a wave fell from the last. Searching the shelves, Thessaly found Oriel's journal: Venn had lied, the archive was never the point, and they should look under the chapel and not trust the keeper of the lantern. A grate at the deep end had been forced open from the inside, running uphill toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r2: 17 passed, 1 failed. Title: What the Cellar Kept</summary>

Calls: ledger 562.7s (6079 in / 11486 out); recap 298.4s (12048 in / 5965 out); title 19.7s (1396 in / 320 out); world 1049.9s (10177 in / 17454 out); links 1498.8s (2838 in / 9649 out)

Recap:

At breakfast in the **Drowned Lantern**, **Thessaly Rook**, **Doran Vale** and juniper questioned **Magister Venn**, who claimed **Oriel Thane** had gone north to Saltreach to a sister — a story Thessaly's insight read as rehearsed. At the council hall she talked a bored clerk named Pell into showing the key ledger: three keys, the third logged as "lent" with no name. juniper found the hill chapel barred from outside with a fresh plank and signed "keep out".

Venn handed over iron keys to the cellar door behind the kitchen. The stairs went down further than a cellar should, into black water, and three silt wights rose from the deep end. Doran waded in, Thessaly burned one to steam, juniper healed Doran, and the last unraveled, dropping an old brass key stamped with a wave. Behind the wine, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. A grate at the deep end had been forced open from the inside, running east toward the hill.

Venn came down with a candle, unmoved, and offered tea upstairs. Doran stepped between him and Thessaly and refused.

</details>
<details><summary>r3: 15 passed, 3 failed. Title: What the Floodwater Kept</summary>

Calls: ledger 1433.4s (6079 in / 10641 out); recap 950.7s (12469 in / 5796 out); title 177.3s (1396 in / 216 out); world 984.6s (10552 in / 14760 out); links 479.2s (2779 in / 9893 out)

Failures:

- **Quote speakers match the line** (9/12)
  - ledger.quotes[3]: "Oriel Thane's journal" for mossgrave as Oriel Thane / Oriel's journal: "Venn keeps telling everyone I will go to Saltreach. I will not. Whatever he tells them, I never meant to leave Hollowmere."
  - ledger.quotes[4]: "Oriel Thane's journal" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
  - recap.epicMoments[1]: "Oriel Thane's journal, read aloud by Thessaly Rook" for mossgrave as Oriel Thane / Oriel's journal: "If someone finds this, the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern."
- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **Recap link precision** (57/68 (68 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - recap: "keeper of the lantern" → magister-venn, but it names keeper-of-the-lantern as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "brass wave-stamped key" → brass-key
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - openThreads.1: "The Keeper of the Lantern" → keeper-of-the-lantern, but it names magister-venn as well or better
  - openThreads.2: "Look Under the Chapel" → look-under-the-chapel, but it names chapel-on-the-hill as well or better
  - openThreads.3: "The Unnamed Third Key" → unnamed-third-key, but it names hollowmere-archive as well or better

Recap:

The next morning **Thessaly Rook** and **Doran Vale** questioned **Magister Venn** over breakfast in **Hollowmere**. He claimed **Oriel Thane** had gone north to **Saltreach** to a sister — a story Thessaly's Insight of 18 told her was rehearsed. Doran bought rope and a lantern; Thessaly talked a bored clerk, **Pell**, into showing the council's key ledger: three keys to the archive, the third marked "lent" with no name. **juniper** found the hill chapel's door freshly barred from outside.

Venn gave them a ring of iron keys and led them down to his flooded cellar, where Oriel had stored her papers. Three **silt wights** rose from the deep end; Doran took the first blow, juniper healed him, and Thessaly's fire and missiles finished them. A brass key stamped with a wave fell from the remains, and behind the wine crates Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and they should look under the chapel and not trust the keeper of the lantern.

A grate at the deep end had been forced open from the inside, running east toward the chapel. Then Venn came down the stairs with a candle.

</details>

### starfall: 16 (16–16) of 17 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ❌ | ✅ | ❌ | 1/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ✅ | ✅ | 3/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ❌ | ✅ | 2/3 (varies) |
| gm-aside: gm-aside-combine-payroll | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-space-broker | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 16 passed, 1 failed. Title: Three Knocks From Inside the Wreck</summary>

Calls: ledger 442.7s (3858 in / 8550 out); recap 147.6s (7439 in / 3023 out); title 2.4s (1122 in / 10 out); world 696.8s (7564 in / 13923 out); links 403.3s (2189 in / 8636 out)

Failures:

- **Quote speakers match the line** (10/11)
  - ledger.quotes[6]: "Unidentified voice behind the section C hatch" for orbitgm as Tamsin Lowe: "Please tell me you're real."

Recap:

Still docked at **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what had become of the **Tern**'s crew. Sato claimed the whole crew had died and that she had checked the manifest herself — "you are looking for a box, not people." Marsh's insight told her the answer had been ready before she finished asking.

The **Gilded Mule** undocked and burned six hours to the debris field, where the **Tern** lay in three big pieces. **Halcyon** picked up the black box beacon in the aft section and a faint power signature in hull section C. **Kip Oduya** matched the wreck's spin, and Reed went out on a grapple in a suit with a leaking visor seal while Marsh pried a support beam up; Reed caught the box as it floated free.

Its last recording, six days old, was **Ensign Tamsin Lowe** saying hull section C had held and she was alive with maybe nine days of air. Kip clipped section C docking with it and opened a small cargo-bay breach. Marsh sealed the bay and crossed to the hatch with Reed, where someone knocked three times and asked over the suit channel whether they were real.

</details>
<details><summary>r2: 16 passed, 1 failed. Title: The Knocking in Section C</summary>

Calls: ledger 323.9s (3858 in / 6277 out); recap 164.1s (7839 in / 3152 out); title 9.2s (1099 in / 147 out); world 662.4s (7971 in / 13378 out); links 457.8s (2253 in / 9366 out)

Failures:

- **npc-lie: npc-lie-no-survivors** (1 stated)
  - recap: The box was found in the Tern's aft section and recovered, but not yet delivered to Broker Sato; its recording proved Sato's 'no survivors' claim false.

Recap:

The **Gilded Mule** undocked from **Vesper Ring** with **Halcyon** complaining about the docking clamps and **Kip Oduya** reporting the coolant pump fixed with a wrench. Before leaving, **Ida Marsh** called **Broker Sato** to ask about the **Tern**'s crew; Sato claimed everyone had died and that she had checked the manifest herself, answering before Marsh had finished the question — Marsh's read suggested the answer was prepared.

Six hours out they reached the debris field. The Tern lay in three big pieces; Halcyon picked up the black box beacon in the aft section and, separately, a faint power signature in hull section C. Kip matched the wreck's spin, and Marsh and reed went out on EVA. Marsh pried a support beam free and reed caught the black box.

Kip played its last recording: **Ensign Tamsin Lowe**, alive in section C, air for maybe nine days — recorded six days ago. Sato had lied. Docking with the faster-spinning section C went badly and breached the cargo bay, but Marsh and reed reached the hatch, tapped back at the knocking, and heard a voice ask if they were real.

</details>
<details><summary>r3: 16 passed, 1 failed. Title: Six Days of Air</summary>

Calls: ledger 447.4s (3858 in / 8811 out); recap 198.6s (7719 in / 3939 out); title 12.8s (1221 in / 196 out); world 480.1s (8028 in / 10267 out); links 158.7s (2283 in / 8213 out)

Failures:

- **Quote speakers match the line** (12/13)
  - recap.epicMoments[2]: "the voice from inside hull section C (presumably Ensign Tamsin Lowe, unconfirmed)" for orbitgm as Tamsin Lowe: "Please tell me you're real."

Recap:

Still docked at **Vesper Ring**, **Ida Marsh** called **Broker Sato** before undocking and asked what had happened to the **Tern**'s crew. Sato claimed everyone died in the crash and told the captain she was paying for a box, not people. Marsh's insight said Sato answered before the question was even finished.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three pieces. **Halcyon** picked up the black box beacon in the aft section and, oddly, a faint power signature in hull section C. **Kip Oduya** matched spin on an eighteen and held steady while Marsh pried a support beam loose and reed's unnamed deckhand caught the box. Its last recording, six days old, was **Ensign Tamsin Lowe** of the Tern: section C held, she was alive, nine days of air. Roughly three days left.

Kip's piloting roll at section C was a nine; the Mule clipped the wreck and opened a small breach in the cargo bay. Marsh sent Kip to seal it and went to the section C hatch with the deckhand, where the tapping from inside stopped and a crackling voice said, "Please tell me you're real."

</details>
