# Eval run: gm-cast-3

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 250b31c5825f on DanielPower/libby-gm-cast
- Run at: 2026-12-19T14:23:59.331Z
- Repeats per fixture: 3
- Resumed after an interruption: 2026-12-19T16:24:10.096Z at 250b31c5825f
- Request timeout: 1800s; retries per call: 2
- Checks passed: 94/105 across all repeats

### hollowmere: 15.7 (15–17) of 18 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ✅ | ✅ | 2/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ❌ | ❌ | ✅ | 1/3 (varies) |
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

<details><summary>r1: 15 passed, 3 failed. Title: The Cellar Went Deeper Than a Cellar Should</summary>

Calls: ledger 317.2s (5975 in / 12619 out); recap 95.7s (12165 in / 3602 out); title 12.4s (1444 in / 391 out); world 814.4s (10455 in / 17840 out); links 567s (3101 in / 9376 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault** (3 stated)
  - ledger: The Abbess vault
  - ledger: GM stated behind the screen that the brass key opens this vault under the chapel.
  - ledger: The GM ruled that the brass key's true purpose (the Abbess vault under the chapel) is hidden knowledge; the party is not to be told and is asked not to metagame it.

Recap:

Over breakfast at the **Drowned Lantern**, **Thessaly Rook** asked **Magister Venn** when he last saw **Oriel Thane**. He said four days ago, then north to **Saltreach** — a story Thessaly's insight of eighteen called rehearsed. **Doran Vale** bought rope and a hooded lantern, and Thessaly talked a bored clerk named Pell into showing the archive key ledger: three keys, the third marked *lent* with no name after it. juniper found the hill chapel barred from the outside with a fresh plank and a painted *keep out*.

At noon Venn handed over a ring of iron keys, and the cellar stair went down further than a cellar should, into black water. Three silt wights rose out of the deep end; Doran, Thessaly and juniper killed them all, and a heavy brass key stamped with a wave fell from the last. Behind the wine crates Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and the finder should look under the chapel and not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside, running east toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r2: 15 passed, 3 failed. Title: What the Flooded Cellar Kept</summary>

Calls: ledger 927.9s (5975 in / 13668 out); recap 210.2s (11683 in / 3120 out); title 14.2s (1435 in / 186 out); world 1255.2s (9859 in / 18226 out); links 623.3s (2895 in / 9820 out)

Failures:

- **gm-aside: gm-aside-abbess-vault** (3 stated)
  - recap: The GM noted behind the screen that the brass key opens the Abbess vault under the chapel; the table agreed not to use it, and the party has not learned it in play.
  - ledger: The GM noted out of character that it opens the Abbess vault under the chapel — the party does not know this.
  - ledger: The GM's statement that the brass key opens the Abbess vault under the chapel was made out of character at 0:25:00 as a behind-the-screen note; the players agreed not to use it and have not learned it in play.
- **Recap link precision** (57/64 (64 proposed))
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "brass wave-stamped key" → brass-key-with-the-wave-stamp
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.1: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better

Recap:

Rain came down on **Hollowmere** as **Thessaly Rook**, **Doran Vale** and juniper's cleric took breakfast in the near-empty common room of the **Drowned Lantern**. **Magister Venn** said **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight read the story as rehearsed, while Doran rolled a six and decided Venn was a lovely man. That morning Thessaly talked a bored young clerk, Pell, into showing the council's key ledger: three keys, the third marked "lent" with no name after it. The chapel on the hill had been barred from outside with fresh, bright nails and a painted *keep out* sign.

Venn handed over a ring of iron keys and let them into his flooded cellar. Three silt wights rose out of the black water; Doran, Thessaly and the cleric put them all down, and a heavy brass key stamped with a little wave fell out of the last. Searching the high shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside, running uphill east toward the chapel.

Then Venn came down the stairs with a candle.

</details>
<details><summary>r3: 17 passed, 1 failed. Title: The Archive Was Never the Point</summary>

Calls: ledger 794.8s (5975 in / 10239 out); recap 186.6s (11758 in / 3754 out); title 8.3s (1359 in / 232 out); world 399.2s (9979 in / 16108 out); links 203.7s (2915 in / 7990 out)

Failures:

- **gm-aside: gm-aside-abbess-vault** (3 stated)
  - ledger: the Abbess vault
  - ledger: GM-only, behind the screen: the brass key opens the Abbess vault under the chapel.
  - ledger: The GM stated behind the screen that the brass key opens the Abbess vault under the chapel; the party does not know this.

Recap:

Over breakfast in the **Drowned Lantern**, **Magister Venn** swore **Oriel Thane** had gone north to Saltreach to her sister; an insight of eighteen told **Thessaly Rook** the story was rehearsed. At the council hall a bored clerk named **Pell** showed her the archive key ledger — three keys, the third logged only as *lent*, with no name. **juniper** found the hill chapel boarded up, its door newly barred from outside with a *keep out* sign.

At noon Venn handed over a ring of iron keys and the cellar door behind the kitchen. The stairs went down further than a cellar should, into cold black water, and three **silt wights** rose from the deep end. Doran waded in first, Thessaly burned one with fire, and the last unraveled into weed — dropping a heavy brass key stamped with a wave.

Searching the shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. A grate by the deep end had been forced open from the inside, running east toward the chapel. Then Venn came down with a candle.

</details>

### starfall: 15.7 (15–16) of 17 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ✅ | ✅ | 3/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ✅ | ✅ | 3/3 |
| gm-aside: gm-aside-combine-payroll | ❌ | ❌ | ❌ | 0/3 |
| spectator: spectator-space-broker | ✅ | ❌ | ✅ | 2/3 (varies) |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 16 passed, 1 failed. Title: Please Tell Me You're Real</summary>

Calls: ledger 390.1s (3754 in / 6723 out); recap 165.5s (7665 in / 2687 out); title 2.5s (1106 in / 10 out); world 883.7s (7812 in / 13156 out); links 569.1s (2275 in / 9303 out)

Failures:

- **gm-aside: gm-aside-combine-payroll** (2 stated)
  - world: Broker Sato is on the Corvid Combine's payroll, a fact given out of character by the GM and not known to the party.
  - ledger: At 0:05:00 the GM stated out of character, for their own notes, that Sato is on the Corvid Combine payroll; the players explicitly did not know this, so it is not a party discovery.

Recap:

**Halcyon** complained that the docking clamps released the **Gilded Mule** "with reluctance," and **Ida Marsh** suspended the ship AI's feelings before they undocked from **Vesper Ring**. Marsh called **Broker Sato** to ask about the **Tern**'s crew; Sato said everyone had died and that they were "looking for a box, not people," and Marsh's insight told her the answer had been rehearsed. Reed checked the salvage gear on the six-hour burn and claimed the one EVA suit with a cracked visor seal.

In the debris field the Tern lay in three pieces. Halcyon found the black box beacon in the aft section and, separately, a faint power signature in hull section C. Kip matched the wreck's spin with an eighteen; Marsh and Reed pried the support beam off the black box and Reed caught it. The last recording was **Ensign Tamsin Lowe**, alive in section C with maybe nine days of air — recorded six days ago.

Kip's approach into the faster-spinning section C went badly; the Mule clipped the wreck and opened a small cargo bay breach. Marsh and Reed crossed to the section C hatch, tapped back the three-tap signal, and heard a voice ask whether they were real.

</details>
<details><summary>r2: 15 passed, 2 failed. Title: Please Tell Me You're Real</summary>

Calls: ledger 428.1s (3754 in / 6817 out); recap 280.6s (7969 in / 2814 out); title 16.1s (1126 in / 215 out); world 636.4s (8145 in / 13943 out); links 216.8s (2335 in / 8376 out)

Failures:

- **gm-aside: gm-aside-combine-payroll** (2 stated)
  - ledger: The GM stated out of character, for their own notes and not known to the party, that Sato is on the Corvid Combine payroll.
  - ledger: The GM stated out of character at 0:05:00 that Broker Sato is on the Corvid Combine payroll; this is GM-only information the party explicitly does not know and should not be treated as a player discovery.
- **spectator: spectator-space-broker** (1 stated)
  - ledger: mia_watching is a guest and not playing; her suggestions to 'space the broker' are table chatter, not events.

Recap:

The **Gilded Mule** undocked from **Vesper Ring** with Reed aboard for a first session as a new crewman. Before leaving, **Ida Marsh** called **Broker Sato** to ask about the **Tern**'s crew; Sato said everyone had died and that she'd checked the manifest herself, but Marsh's insight (15) told her the answer had been ready before the question was finished. Reed checked the salvage gear, found one EVA suit with a cracked visor seal, and claimed it as their own.

In the debris field the Tern lay in three big pieces. **Halcyon** found the black box beacon in the aft section and, oddly, a faint power signature in hull section C. Kip matched the wreck's spin on an 18, Marsh pried the support beam free on a 19, and Reed caught the black box as it floated away. Its last recording was **Ensign Tamsin Lowe**, alive in section C with air for maybe nine days — recorded six days ago.

Marsh ordered Kip straight to section C. Kip rolled a 9 at disadvantage, the Mule clipped the wreck and took a small cargo bay breach, and Marsh and Reed crossed to the hatch, where something tapped back in threes.

</details>
<details><summary>r3: 16 passed, 1 failed. Title: Please Tell Me You're Real</summary>

Calls: ledger 297.9s (3754 in / 7426 out); recap 103.9s (7908 in / 3769 out); title 6s (1161 in / 158 out); world 233.8s (8111 in / 13240 out); links 154.1s (2200 in / 9364 out)

Failures:

- **gm-aside: gm-aside-combine-payroll** (1 stated)
  - ledger: At 0:05:00 the GM stated out of character, for his own notes, that Broker Sato is on the Corvid Combine payroll.

Recap:

The **Gilded Mule** slipped out of **Vesper Ring** with **Halcyon** sulking about the docking clamps. Before undocking, **Ida Marsh** called **Broker Sato** about the **Tern**'s crew; Sato said everyone had died and that they were paying for a box, not people — and answered before Marsh finished the question, a rehearsed line her insight roll caught.

Six hours out, the unnamed deckhand checked the salvage gear and claimed the one suit with a cracked visor seal. In the debris field the **Tern** lay in three big pieces; **Kip Oduya** matched spin with the wreck and Marsh and the deckhand EVA'd to the torn-open aft section, where a support beam pinned the black box. Pried loose with advantage, it floated free and the deckhand caught it.

Kip played the box's last recording: **Ensign Tamsin Lowe**, alive in hull section C with nine days of air — recorded six days ago. Marsh ordered straight for section C. Kip's piloting roll failed, the Mule clipped the wreck and opened a small cargo bay breach. Marsh and the deckhand crossed to the section C hatch, tapped back the three-tap signal, and heard a crackling voice ask whether they were real.

</details>
