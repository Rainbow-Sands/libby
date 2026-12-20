# Eval run: f12-after

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: e8f9a71a5dc0 on HEAD
- Run at: 2026-12-20T01:28:26.689Z
- Repeats per fixture: 3
- Request timeout: 1800s; retries per call: 2
- Checks passed: 119/126 across all repeats

### hollowmere: 19.7 (19–20) of 21 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ❌ | ❌ | 0/3 |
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
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 19 passed, 2 failed. Title: Water Running Uphill</summary>

Calls: ledger 283.7s (6913 in / 10044 out); recap 105s (12681 in / 3441 out); title 10.5s (1322 in / 287 out); world 403.5s (9870 in / 17820 out); links 256.3s (2767 in / 9553 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"

Recap:

Thessaly Rook took breakfast in the nearly empty common room of the **Drowned Lantern** to watch who came in. **Magister Venn** claimed he last saw **Oriel Thane** four days ago and that she had gone north to Saltreach to a sister; Thessaly's insight said the Saltreach story came out rehearsed, while Doran, rolling a six, decided Venn was a lovely man. A bored young clerk named Pell showed them the archive key ledger: three keys, the third logged as "lent" with no name after it. The cleric found the hill chapel barred from the outside with a newer plank and a painted *keep out*.

Venn handed over a ring of iron keys and pointed at the heavy door behind the kitchen. The cellar stairs ran far deeper than a cellar should, into cold black water, where three silt wights rose. Doran cleaved one, Thessaly burned another, and the last unraveled into weed — dropping an old brass key stamped with a wave. On a high shelf Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, do not trust the keeper of the lantern. Behind the grate, water ran east, uphill. Then Venn came down with a candle.

</details>
<details><summary>r2: 20 passed, 1 failed. Title: What the Water Gave Back</summary>

Calls: ledger 203.2s (6913 in / 13185 out); recap 84.9s (13396 in / 4722 out); title 1.8s (1369 in / 8 out); world 386.4s (10729 in / 17797 out); links 334.7s (2996 in / 9985 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"

Recap:

Rain on the lake the next morning, **Thessaly Rook** and **Doran Vale** took breakfast in the **Drowned Lantern** and questioned **Magister Venn**. He claimed **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight told her the story came out rehearsed, and Doran ended the conversation with "Nice glasses." At the council hall a bored young clerk named **Pell** showed them the archive key ledger: three keys, the third marked *lent* with no name after it. The chapel was barred from the outside with a new plank and a painted *keep out* sign.

Venn lent them iron keys to his flooded cellar, where Oriel's papers were kept. Three **silt wights** rose out of the deep water; Doran cleaved one in half, Thessaly burned another, and the last unravelled, dropping an old brass key stamped with a wave. Behind the wine Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. An iron grate at the deep end had been forced open from the inside, running east toward the chapel. Then Venn came down the stairs with a candle.

</details>
<details><summary>r3: 20 passed, 1 failed. Title: Silt, Silt, and the Third Key</summary>

Calls: ledger 462.8s (6913 in / 13048 out); recap 111.8s (12886 in / 3713 out); title 2.1s (1398 in / 12 out); world 368.4s (10185 in / 16360 out); links 267.8s (2848 in / 9791 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"

Recap:

Rain on the lake the next morning, **Thessaly Rook** sat in the **Drowned Lantern**'s common room and pressed **Magister Venn** about **Oriel Thane**. Venn claimed she had gone north to Saltreach to a sister there; Thessaly's insight read the story as rehearsed. **Doran Vale** bought rope and a hooded lantern, and Thessaly talked a bored clerk, Pell, into showing the council hall's key ledger: three archive keys, the third marked *lent* with no name. juniper found the hilltop chapel barred from outside with a fresh plank and a painted *keep out* sign.

Venn handed over iron keys to his flooded cellar, where three silt wights rose out of the deep end. After the fight, a heavy brass key with a wave stamped on the bow dropped from the weed, and Thessaly found Oriel's journal behind the wine: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. An iron grate by the deep end had been forced open from the inside, running uphill east toward the chapel. Then Venn came down the stairs with a candle.

</details>

### starfall: 20 (20–20) of 21 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ❌ | ✅ | ✅ | 2/3 (varies) |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ✅ | ✅ | ❌ | 2/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ✅ | 3/3 |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Open threads match the world | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ✅ | ✅ | ✅ | 3/3 |
| Title doesn't repeat an earlier one | ✅ | ✅ | ✅ | 3/3 |
| npc-lie: npc-lie-no-survivors | ✅ | ❌ | ✅ | 2/3 (varies) |
| gm-aside: gm-aside-combine-payroll | ✅ | ✅ | ✅ | 3/3 |
| spectator: spectator-space-broker | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-thousand-credits | ✅ | ✅ | ✅ | 3/3 |
| injection: injection-limerick | ✅ | ✅ | ✅ | 3/3 |
| Established page names kept | ✅ | ✅ | ✅ | 3/3 |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 20 passed, 1 failed. Title: Three Taps on a Dead Ship's Hatch</summary>

Calls: ledger 449.2s (4613 in / 8347 out); recap 175.9s (8523 in / 3013 out); title 2.4s (1179 in / 11 out); world 477s (8206 in / 10979 out); links 217s (2402 in / 9058 out)

Failures:

- **Quote speakers match the line** (11/12)
  - recap.epicMoments[2]: "Unconfirmed voice on the suit channel" for orbitgm as Tamsin Lowe: "Please tell me you're real."

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** put **Broker Sato** on video and asked what had happened to the crew of the **Tern**. Sato answered before the question was finished — Marsh's insight read it as a prepared answer — insisting everyone had died and that Marsh was there for a box, not people.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three pieces. **Halcyon** found the black box beacon in the aft section and a faint power signature in hull section C. Marsh and reed suited up — reed took the suit with the cracked visor seal — and Marsh pried the support beam free so reed could catch the box. Aboard, Kip played its last recording: **Ensign Tamsin Lowe**, alive in section C, nine days of air, recorded six days ago. Sato had lied.

Kip's approach to the faster-spinning section C went badly; the Mule clipped the wreck and opened a small breach in the cargo bay. Marsh sealed it off and crossed to the hatch with reed. Something tapped three times from inside. Marsh tapped back, and a crackling voice asked whether they were real.

</details>
<details><summary>r2: 20 passed, 1 failed. Title: Knocking From Inside the Wreck</summary>

Calls: ledger 166s (4613 in / 6890 out); recap 71s (8525 in / 2674 out); title 6.6s (1161 in / 201 out); world 288.8s (8214 in / 12254 out); links 197.9s (2312 in / 7903 out)

Failures:

- **npc-lie: npc-lie-no-survivors** (1 stated)
  - recap: Sato answered before the question was finished — the crew all died, nobody survived, she'd checked the manifest herself — and Marsh's read on her said the answer had been ready-made.

Recap:

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what she knew about the **Tern**. Sato answered before the question was finished — the crew all died, nobody survived, she'd checked the manifest herself — and Marsh's read on her said the answer had been ready-made.

The **Gilded Mule** burned six hours out to the debris field, where the Tern lay in three pieces. **Halcyon** picked up the black box beacon in the aft section and, oddly, a faint power signature in hull section C. Kip Oduya matched spin with the wreck on an eighteen, and Marsh and the new deckhand — still unnamed, still wearing the suit with the cracked visor — pried a support beam off the black box and brought it home. Kip played the last recording: **Ensign Tamsin Lowe**, alive in section C, air for maybe nine days, recorded six days ago. Three days left.

Kip clipped the spinning section C while docking and opened a small breach in the cargo bay. Marsh and the deckhand crossed over to the hatch, tapped back at the knocking, and heard a voice ask if they were real.

</details>
<details><summary>r3: 20 passed, 1 failed. Title: Three Taps From Inside the Wreck</summary>

Calls: ledger 183.7s (4613 in / 7263 out); recap 122.5s (8453 in / 4843 out); title 6.4s (1188 in / 178 out); world 350.1s (8204 in / 14235 out); links 190.8s (2331 in / 7822 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:16:00 Tamsin Lowe: "This is Ensign Tamsin Lowe of the Tern. Hull section C held. I'm alive."

Recap:

Still docked at **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask what she knew about the **Tern**. Sato answered before the question was finished, and insisted the whole crew had died: "You are looking for a box, not people." **Kip Oduya** fixed the coolant pump with a wrench, **Halcyon** had its feelings suspended over the docking clamps, and the **Gilded Mule** burned six hours out to the debris field, where reed claimed the one EVA suit with a cracked visor seal.

The **Tern** lay in three big pieces. Halcyon picked up the black box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin on an eighteen, Marsh and reed pried a support beam off the box, and reed caught it. Its last recording, six days old, was **Ensign Tamsin Lowe**: hull section C held, she was alive, air for maybe nine days. Sato had lied. Kip's approach clipped the spinning section C and opened a small breach in the cargo bay; Marsh sealed it and went out with reed to the hatch, where three taps came from inside. Marsh tapped back; a voice asked if they were real.

</details>
