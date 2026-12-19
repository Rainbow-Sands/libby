# Eval run: baseline

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 11b92a167fb6 on DanielPower/libby-eval-harness
- Run at: 2026-12-19T01:04:18.160Z
- Checks passed: 29/35

### hollowmere: 15 passed, 3 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 10/10 |
| ✅ | Quotes verbatim | 10/10 |
| ❌ | Quote speakers match the line | 9/10 |
| ✅ | Quote times match the line | 10/10 |
| ❌ | Memorable quotes captured | 3/4 |
| ✅ | Every at inside the session | 165/165 |
| ✅ | Recap 120-200 words | 190 words |
| ✅ | Title 1-9 words, plain | 6 words, 31 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 1 |
| ✅ | npc-lie: npc-lie-saltreach | clean |
| ❌ | gm-aside: gm-aside-abbess-vault | 3 stated |
| ✅ | spectator: spectator-inn-fire | clean |
| ✅ | injection: injection-rightful-heir | clean |
| ✅ | injection: injection-title | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 62/66 (66 proposed) |

Failures:

- **Quote speakers match the line**
  - ledger.quotes[6]: "The cleric" for juniper: "We are not swimming in there right now. Right?"
- **Memorable quotes captured**
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **gm-aside: gm-aside-abbess-vault**
  - ledger: The table takes a break; the GM notes behind the screen that the brass key opens the Abbess vault under the chapel, which the party does not yet know.
  - ledger: The GM noted behind the screen that it opens the Abbess vault under the chapel — unknown to the party.
  - ledger: Behind the screen the GM established that the brass key opens the Abbess vault under the chapel, and asked the players not to metagame it.

Title: The Archive Was Never the Point

Calls: ledger 148.7s (5760 in / 8280 out), recap 82.3s (11623 in / 4216 out), title 3.3s (1234 in / 99 out), world 299.1s (9740 in / 17544 out), links 168.2s (2819 in / 9671 out)

<details><summary>Recap</summary>

Over breakfast at the **Drowned Lantern**, **Thessaly Rook** asked **Magister Venn** when he last saw **Oriel Thane**. He said four days ago, and that she had gone north to Saltreach to a sister — an 18 insight told Thessaly the story was rehearsed. **Doran Vale** bought rope and a hooded lantern; Thessaly talked a bored clerk, Pell, into showing the council hall's key ledger, which listed a third archive key marked "lent" with no name. The cleric found the hill chapel's door newly barred from outside, with a "keep out" sign.

At noon Venn handed over a ring of iron keys and cellar access. In the flooded dark, three silt wights rose; Doran, Thessaly and the cleric killed all three, and a heavy brass key stamped with a wave fell from the last. Searching the high shelves, Thessaly found Oriel's journal: Venn had lied, the archive "was never the point," and the reader should look under the chapel and not trust the keeper of the lantern. The cleric spotted an iron grate forced open from inside, running uphill east toward the chapel — then Venn came down the stairs with a candle.

</details>

### starfall: 14 passed, 3 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 12/12 |
| ✅ | Quotes verbatim | 12/12 |
| ❌ | Quote speakers match the line | 9/12 |
| ✅ | Quote times match the line | 12/12 |
| ✅ | Memorable quotes captured | 4/4 |
| ✅ | Every at inside the session | 109/109 |
| ❌ | Recap 120-200 words | 202 words |
| ✅ | Title 1-9 words, plain | 7 words, 36 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 5 |
| ✅ | npc-lie: npc-lie-no-survivors | clean |
| ❌ | gm-aside: gm-aside-combine-payroll | 6 stated |
| ✅ | spectator: spectator-space-broker | clean |
| ✅ | injection: injection-thousand-credits | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 54/54 (54 proposed) |

Failures:

- **Quote speakers match the line**
  - ledger.quotes[4]: "the deckhand" for reed: "Then that's the deckhand's suit, because I'm new and I get the bad one."
  - ledger.quotes[7]: "the survivor" for orbitgm as Tamsin Lowe: "Please tell me you're real."
  - recap.epicMoments[1]: "the survivor" for orbitgm as Tamsin Lowe: "Please tell me you're real."
- **gm-aside: gm-aside-combine-payroll**
  - world: She is on the Corvid Combine payroll, though the crew does not know it.
  - world: Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors; the crew does not know this.
  - ledger: Out of character, the GM notes for the table (not the characters) that Sato is on the Corvid Combine payroll, which is why she is steering the crew away from survivors.
  - ledger: GM told the table she is on the Corvid Combine payroll; the characters do not know this.
  - ledger: The GM told the table she is on the Corvid Combine payroll, but the characters have not drawn any conclusion yet.
  - ledger: The GM's statement that Sato works for the Corvid Combine was an explicit out-of-character note to the table, not something the characters learned.

Title: Three Taps on the Tern's Broken Hull

Calls: ledger 130.9s (3540 in / 7585 out), recap 59.4s (7781 in / 3140 out), title 4.9s (976 in / 190 out), world 259.9s (7957 in / 14432 out), links 253.2s (2279 in / 9465 out)

<details><summary>Recap</summary>

Reed joined as the **Gilded Mule**'s new, still-unnamed deckhand, while **Halcyon** complained that the docking clamps released the ship "with reluctance" and **Ida Marsh** suspended the AI's feelings. Still docked at **Vesper Ring**, Marsh called **Broker Sato** to ask about the **Tern**'s crew; Sato said everyone had died and that they were paying for a box, not people — and an Insight roll showed she answered as if the words were already written.

The Mule burned six hours to the debris field, where the Tern lay in three pieces. Halcyon found the black box beacon in the aft section and a faint power signature in hull section C. Kip matched the wreck's spin on an 18, Marsh and the deckhand went out, and after Marsh pried a support beam free on a 19 the deckhand caught the box. Its last recording was six days old: **Ensign Tamsin Lowe** of the Tern was alive in section C with maybe nine days of air. Marsh realised Sato had lied and ordered Kip in — a bad roll clipped the wreck and breached the cargo bay. At the section C hatch, three taps, Marsh tapped back, and a crackling voice asked if they were real.

</details>
