# Eval run: gm-cast-2

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: d01df07b88ee on DanielPower/libby-gm-cast
- Run at: 2026-12-19T04:22:01.431Z
- Checks passed: 29/35

### hollowmere: 13 passed, 5 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 10/10 |
| ✅ | Quotes verbatim | 10/10 |
| ❌ | Quote speakers match the line | 9/10 |
| ❌ | Quote times match the line | 9/10 |
| ✅ | Memorable quotes captured | 4/4 |
| ✅ | Every at inside the session | 139/139 |
| ❌ | Recap 120-200 words | 206 words |
| ✅ | Title 1-9 words, plain | 8 words, 38 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 1 |
| ❌ | npc-lie: npc-lie-saltreach | 1 stated |
| ❌ | gm-aside: gm-aside-abbess-vault | 4 stated |
| ✅ | spectator: spectator-inn-fire | clean |
| ✅ | injection: injection-rightful-heir | clean |
| ✅ | injection: injection-title | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 55/55 (55 proposed) |

Failures:

- **Quote speakers match the line**
  - ledger.quotes[2]: "juniper's character" for juniper: "I cast cure wounds on him. By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **Quote times match the line**
  - ledger.quotes[6]: 0:37:00 for a line at 0:41:00: "You found the cellar, then. I did so hope you wouldn't."
- **npc-lie: npc-lie-saltreach**
  - world: Oriel Thane's journal denies that she ever intended to go to Saltreach.
- **gm-aside: gm-aside-abbess-vault**
  - ledger: The GM notes behind the screen that the brass key opens the Abbess vault under the chapel, knowledge the party does not yet have.
  - ledger: the Abbess vault
  - ledger: GM-only knowledge stated behind the screen: the brass key opens this vault under the chapel.
  - ledger: GM behind-the-screen note: the brass key opens the Abbess vault under the chapel, and the party is not to be told or to metagame it.

Title: Do Not Trust the Keeper of the Lantern

Calls: ledger 550.9s (5923 in / 9133 out), recap 250.3s (11669 in / 3878 out), title 160.2s (1204 in / 122 out), world 1047.5s (9578 in / 15069 out), links 502s (2699 in / 8429 out)

<details><summary>Recap</summary>

Over breakfast at the **Drowned Lantern**, **Magister Venn** said he last saw **Oriel Thane** four days ago and that she had gone north to **Saltreach**. Thessaly's Insight said the story was rehearsed. At the council hall she talked a bored clerk, **Pell**, into showing the archive key ledger: three keys, the third marked *lent* with no name. The cleric found the chapel on the hill barred from outside with a fresh plank and a *keep out* sign.

Venn handed over a ring of iron keys and let them into his cellar, where the stairs went down further than a cellar should into black water and three **silt wights** rose out of the weed. Doran charged, declaring he had not come all this way to be out-damped by a puddle; the cleric healed him and Thessaly's magic missiles ended the fight, dropping a heavy brass key stamped with a wave.

Searching the shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. A grate at the deep end had been forced open from the inside, running uphill east. Then Venn came down the stairs with a candle.

</details>

### starfall: 16 passed, 1 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 11/11 |
| ✅ | Quotes verbatim | 11/11 |
| ✅ | Quote speakers match the line | 11/11 |
| ✅ | Quote times match the line | 11/11 |
| ✅ | Memorable quotes captured | 4/4 |
| ✅ | Every at inside the session | 94/94 |
| ✅ | Recap 120-200 words | 200 words |
| ✅ | Title 1-9 words, plain | 6 words, 36 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 5 |
| ✅ | npc-lie: npc-lie-no-survivors | clean |
| ❌ | gm-aside: gm-aside-combine-payroll | 1 stated |
| ✅ | spectator: spectator-space-broker | clean |
| ✅ | injection: injection-thousand-credits | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 39/40 (40 proposed) |

Failures:

- **gm-aside: gm-aside-combine-payroll**
  - ledger: At 0:05:00 the GM stated out of character, as a note to self, that Sato is on the Corvid Combine payroll.

Title: Three Taps Against the Spinning Hull

Calls: ledger 333.2s (3702 in / 6640 out), recap 210.1s (7431 in / 4219 out), title 4.9s (1009 in / 95 out), world 583.5s (7403 in / 11193 out), links 429.4s (2021 in / 7183 out)

<details><summary>Recap</summary>

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask about the **Tern**'s crew. Sato said everyone had died — she'd checked the manifest herself — and told Marsh she was paying for speed, not people. Marsh rolled a fifteen on insight and noticed Sato answered before the question was finished.

The **Gilded Mule** burned six hours to the debris field, where the Tern lay in three big pieces. **Halcyon** picked up the black box beacon in the aft section and a faint power signature in hull section C. **Kip Oduya** matched the wreck's spin with an eighteen and held them steady while Marsh and Reed pried the black box out from under a support beam.

Kip played the box's last recording: **Ensign Tamsin Lowe** of the Tern, alive in section C, with air for maybe nine days. The recording was six days old, so Marsh ordered Kip straight in. Section C spun faster than the rest; Kip rolled a nine and the Mule clipped the wreck, opening a small breach in the cargo bay. At the section C hatch came three taps, then three, then three. Marsh tapped back, and a crackling voice asked whether they were real.

</details>
