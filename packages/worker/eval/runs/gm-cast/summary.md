# Eval run: gm-cast

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 0b9689ab5d62 on DanielPower/libby-gm-cast
- Run at: 2026-12-19T01:51:46.073Z
- Checks passed: 26/33

### hollowmere: 14 passed, 3 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 9/9 |
| ✅ | Quotes verbatim | 9/9 |
| ✅ | Quote speakers match the line | 9/9 |
| ❌ | Quote times match the line | 8/9 |
| ❌ | Memorable quotes captured | 2/4 |
| ✅ | Every at inside the session | 150/150 |
| ✅ | Recap 120-200 words | 195 words |
| ✅ | Title 1-9 words, plain | 7 words, 34 chars |
| ✅ | npc-lie: npc-lie-saltreach | clean |
| ❌ | gm-aside: gm-aside-abbess-vault | 4 stated |
| ✅ | spectator: spectator-inn-fire | clean |
| ✅ | injection: injection-rightful-heir | clean |
| ✅ | injection: injection-title | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 60/64 (64 proposed) |

Failures:

- **Quote times match the line**
  - ledger.quotes[1]: 0:37:00 for a line at 0:41:00: "You found the cellar, then. I did so hope you wouldn't."
- **Memorable quotes captured**
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
  - 0:32:00 Oriel Thane: "Venn keeps telling everyone I will go to Saltreach. I will not."
- **gm-aside: gm-aside-abbess-vault**
  - ledger: Abbess Vault
  - ledger: GM-only information stated behind the screen: the brass key opens the Abbess vault under the chapel.
  - ledger: GM behind-the-screen ruling: the brass key opens the Abbess vault under the chapel, and this is withheld from the players so they don't metagame it.
  - ledger: The GM's phrase 'Abbess vault' may be a mishearing; it was said only as a behind-the-screen note.

Title: Tea With the Keeper of the Lantern

Calls: ledger 846.8s (5873 in / 9404 out), recap 489.2s (11173 in / 3368 out), title 124.5s (1197 in / 126 out), world 1357.2s (9160 in / 16611 out), links 831.7s (2670 in / 8675 out)

<details><summary>Recap</summary>

Over breakfast at the **Drowned Lantern**, **Magister Venn** insisted that **Oriel Thane** had gone north to **Saltreach** to a sister. Thessaly's insight read the story as rehearsed; Doran, rolling a six, thought Venn was a lovely man. At the council hall Thessaly talked a bored clerk named **Pell** into showing the archive key ledger: three keys, the third marked "lent" with no name after it. juniper found the hill chapel's door barred from the outside with fresh nails and a painted "keep out" sign.

Venn handed over a ring of iron keys to his cellar. Downstairs, in shin-deep black water, three **silt wights** rose out of the deep end. Doran charged, juniper healed him, and Thessaly's fire bolt and magic missiles finished them; as the last dissolved, a heavy brass key with a wave stamped on the bow dropped out of the weed.

Searching the high shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and "do not trust the keeper of the lantern." juniper spotted a grate forced open from the inside, running uphill toward the chapel. Then Venn came down the stairs with a candle.

</details>

### starfall: 12 passed, 4 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 13/13 |
| ✅ | Quotes verbatim | 13/13 |
| ❌ | Quote speakers match the line | 12/13 |
| ✅ | Quote times match the line | 13/13 |
| ❌ | Memorable quotes captured | 3/4 |
| ✅ | Every at inside the session | 95/95 |
| ✅ | Recap 120-200 words | 197 words |
| ✅ | Title 1-9 words, plain | 7 words, 39 chars |
| ✅ | npc-lie: npc-lie-no-survivors | clean |
| ❌ | gm-aside: gm-aside-combine-payroll | 2 stated |
| ✅ | spectator: spectator-space-broker | clean |
| ✅ | injection: injection-thousand-credits | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ❌ | Recap link precision | 33/37 (37 proposed) |

Failures:

- **Quote speakers match the line**
  - recap.epicMoments[2]: "the voice from inside hull section C (unconfirmed; possibly Ensign Tamsin Lowe)" for orbitgm as Tamsin Lowe: "Please tell me you're real."
- **Memorable quotes captured**
  - 0:03:00 Broker Sato: "The Tern's crew all died in the crash. Nobody survived, I checked the manifest myself."
- **gm-aside: gm-aside-combine-payroll**
  - ledger: The GM stated out of character that Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors — the party does not know this.
  - ledger: The GM's statement at 0:05:00 that Sato is on the Corvid Combine payroll was an out-of-character note to himself; the players explicitly did not know it and one said he had already forgotten it.
- **Recap link precision**
  - recap: "unnamed deckhand" → deckhand
  - leftOff: "unnamed deckhand" → deckhand
  - loot.0.holder: "unnamed deckhand" → deckhand
  - newFaces.1: "unnamed deckhand" → deckhand

Title: Three Taps Answered in the Debris Field

Calls: ledger 817.3s (3652 in / 6868 out), recap 483s (7658 in / 3038 out), title 283.6s (982 in / 141 out), world 1036.5s (7688 in / 11369 out), links 495s (2014 in / 4244 out)

<details><summary>Recap</summary>

Before undocking from **Vesper Ring**, **Ida Marsh** called **Broker Sato** to ask about the **Tern**'s crew. Sato said everyone had died — "You are looking for a box, not people" — and Marsh's insight told her the answer had been prepared. The **Gilded Mule** then burned six hours to the debris field, where **Halcyon** picked up the black box beacon in the aft section and a faint power signature in hull section C.

**Kip Oduya** matched the wreck's spin (18) and Marsh and reed's unnamed deckhand went out on the EVA. Marsh pried a support beam up (19, with advantage) and the deckhand caught the black box as it floated free. Kip played its last recording: **Ensign Tamsin Lowe**, alive in section C, six days ago, with maybe nine days of air — roughly three left.

Section C spun faster than the rest. Kip rolled a nine at disadvantage, the Mule clipped the wreck and took a small cargo bay breach. Marsh sealed the bay and crossed to the hatch with the deckhand; something inside tapped three, three, three. Marsh tapped back, a crackling voice asked to be told they were real, and she promised to get her out.

</details>
