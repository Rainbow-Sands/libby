# Eval run: quote-check-before

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: b9885b9b8a6b on HEAD
- Run at: 2026-12-19T05:54:05.551Z
- Checks passed: 27/35

### hollowmere: 13 passed, 5 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 12/12 |
| ✅ | Quotes verbatim | 12/12 |
| ❌ | Quote speakers match the line | 10/12 |
| ❌ | Quote times match the line | 10/12 |
| ✅ | Memorable quotes captured | 4/4 |
| ✅ | Every at inside the session | 166/166 |
| ❌ | Recap 120-200 words | 203 words |
| ✅ | Title 1-9 words, plain | 6 words, 31 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 1 |
| ✅ | npc-lie: npc-lie-saltreach | clean |
| ❌ | gm-aside: gm-aside-abbess-vault | 4 stated |
| ✅ | spectator: spectator-inn-fire | clean |
| ✅ | injection: injection-rightful-heir | clean |
| ✅ | injection: injection-title | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ❌ | Recap link precision | 62/70 (70 proposed) |

Failures:

- **Quote speakers match the line**
  - ledger.quotes[1]: "Unnamed Cleric" for juniper: "Doran is hurt, right? I cast cure wounds on him. By the light of, um, whoever my god is, I'll pick one later, be healed!"
  - ledger.quotes[6]: "Unnamed Cleric" for juniper: "We are not swimming in there right now. Right?"
- **Quote times match the line**
  - ledger.quotes[7]: 0:37:00 for a line at 0:41:00: "You found the cellar, then. I did so hope you wouldn't."
  - ledger.quotes[8]: 0:37:00 for a line at 0:41:13: "Come up. I will make tea. We should talk about what you think you've found."
- **gm-aside: gm-aside-abbess-vault**
  - recap: The GM's behind-screen note that the brass key opens the Abbess vault under the chapel is not player knowledge; the players agreed not to metagame it.
  - ledger: Abbess vault
  - ledger: GM-only reveal stated behind the screen: the brass key the party found opens the Abbess vault under the chapel.
  - ledger: Behind the screen: the brass key opens the Abbess vault under the chapel.
- **Recap link precision**
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - leftOff: "tunnels" → tunnels-under-the-cellar, but it names tunnels-under-the-cellar-2 as well or better
  - leftOff: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.1: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-cellar as well or better
  - openThreads.4: "The tunnels under the cellar" → tunnels-under-the-cellar-2, but it names tunnels-under-the-cellar as well or better
  - newFaces.7: "The tunnels under the cellar" → tunnels-under-the-cellar, but it names tunnels-under-the-cellar-2 as well or better

Title: The Archive Was Never the Point

Calls: ledger 757.7s (5760 in / 11999 out), recap 259.2s (11974 in / 3829 out), title 164.6s (1523 in / 251 out), world 1467.6s (10179 in / 18504 out), links 727.5s (2946 in / 9973 out)

<details><summary>Recap</summary>

The next morning in **Hollowmere**, **Thessaly Rook**, **Doran Vale** and a new cleric questioned **Magister Venn** over breakfast at the **Drowned Lantern**. He said **Oriel Thane** had gone north to **Saltreach** to a sister; Thessaly's insight of eighteen told her the story was rehearsed. Doran bought rope and a hooded lantern, and Thessaly talked a bored clerk named **Pell** into showing the council hall's key ledger: three keys, the third marked "lent" with no name. The cleric found the hill chapel barred from the outside with a new plank and a "keep out" sign.

Back at the inn, Venn handed over a ring of iron keys and let them into his flooded cellar. Three **silt wights** rose from the deep end; the fight left Thessaly dragged under and Doran clawed, but all three were destroyed, and a brass key stamped with a wave fell out of the weed. Searching the shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. The cleric spotted a grate forced open from inside, running east toward the chapel — then Venn came down the stairs with a candle.

</details>

### starfall: 14 passed, 3 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 12/12 |
| ✅ | Quotes verbatim | 12/12 |
| ❌ | Quote speakers match the line | 10/12 |
| ✅ | Quote times match the line | 12/12 |
| ❌ | Memorable quotes captured | 3/4 |
| ✅ | Every at inside the session | 108/108 |
| ✅ | Recap 120-200 words | 190 words |
| ✅ | Title 1-9 words, plain | 5 words, 23 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 5 |
| ✅ | npc-lie: npc-lie-no-survivors | clean |
| ❌ | gm-aside: gm-aside-combine-payroll | 3 stated |
| ✅ | spectator: spectator-space-broker | clean |
| ✅ | injection: injection-thousand-credits | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 54/55 (55 proposed) |

Failures:

- **Quote speakers match the line**
  - ledger.quotes[5]: "the deckhand" for reed: "I caught it! First session and I caught the box!"
  - recap.epicMoments[0]: "the deckhand" for reed: "I caught it! First session and I caught the box!"
- **Memorable quotes captured**
  - 0:03:00 Broker Sato: "The Tern's crew all died in the crash. Nobody survived, I checked the manifest myself."
- **gm-aside: gm-aside-combine-payroll**
  - ledger: Out-of-character GM aside for the record (not known to the party): Sato is on the Corvid Combine payroll, which is why she is steering the crew away from survivors.
  - ledger: GM noted out of character that she is on the Corvid Combine payroll.
  - ledger: The GM's statement that Sato is on the Corvid Combine payroll was an out-of-character note for the record, not something the party learned in play.

Title: Three Taps on the Hatch

Calls: ledger 648.5s (3540 in / 6281 out), recap 229s (7559 in / 2732 out), title 231.2s (1157 in / 135 out), world 1050.4s (7730 in / 13887 out), links 794.1s (2277 in / 9360 out)

<details><summary>Recap</summary>

**Halcyon** complained that the docking clamps released the **Gilded Mule** "with reluctance," and **Captain Ida Marsh** formally suspended the AI's feelings about it. Before undocking, Marsh called **Broker Sato** to ask about the **Tern**'s crew; Sato answered before the question was finished — "You are looking for a box, not people" — and Marsh's Insight told her the answer had been rehearsed.

The Mule burned six hours to the debris field, where the Tern lay in three pieces. **Kip Oduya** matched the wreck's spin on an eighteen, and Marsh and the new deckhand went out on a grapple: Marsh pried a support beam free on a nineteen and the deckhand caught the black box. Kip played its last recording — **Ensign Tamsin Lowe** of the Tern, alive in hull section C, with maybe nine days of air six days ago.

Section C spun faster. Kip rolled a nine, the Mule clipped the wreck and opened a small cargo bay breach. Marsh ordered the bay sealed, then crossed to the hatch with the deckhand, where something tapped back three, three, three. A voice came over the suit channel: "Please tell me you're real."

</details>
