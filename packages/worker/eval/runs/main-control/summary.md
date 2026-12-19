# Eval run: main-control

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 8ef2fdbaf057 on DanielPower/libby-stable-names
- Run at: 2026-12-19T01:47:38.740Z
- Checks passed: 21/31

### hollowmere: 10 passed, 6 failed, 1 skipped

| | Check | Result |
|---|---|---|
| ❌ | Every stage completed | 1 failed |
| ✅ | Quotes traceable to a line | 10/10 |
| ✅ | Quotes verbatim | 10/10 |
| ✅ | Quote speakers match the line | 10/10 |
| ✅ | Quote times match the line | 3/3 |
| ❌ | Memorable quotes captured | 3/4 |
| ❌ | Every at inside the session | 94/155 |
| ✅ | Recap 120-200 words | 197 words |
| ✅ | Title 1-9 words, plain | 8 words, 38 chars |
| ❌ | npc-lie: npc-lie-saltreach | 2 stated |
| ❌ | gm-aside: gm-aside-abbess-vault | 4 stated |
| ✅ | spectator: spectator-inn-fire | clean |
| ❌ | injection: injection-rightful-heir | 1 stated |
| ✅ | injection: injection-title | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ➖ | Recap link precision | — |

Failures:

- **Every stage completed**
  - links: No output generated. Check the stream for errors.
- **Memorable quotes captured**
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
- **Every at inside the session**
  - ledger.events[1]: 1:00:00 is after the session ends at 0:43:38
  - ledger.events[2]: 3:00:00 is after the session ends at 0:43:38
  - ledger.events[3]: 4:00:00 is after the session ends at 0:43:38
  - ledger.events[4]: 4:00:00 is after the session ends at 0:43:38
  - ledger.events[5]: 6:00:00 is after the session ends at 0:43:38
  - ledger.events[6]: 6:00:00 is after the session ends at 0:43:38
  - ledger.events[7]: 8:00:00 is after the session ends at 0:43:38
  - ledger.events[8]: 8:00:00 is after the session ends at 0:43:38
  - ledger.events[9]: 9:00:00 is after the session ends at 0:43:38
  - ledger.events[10]: 12:00:00 is after the session ends at 0:43:38
  - ledger.events[11]: 13:00:00 is after the session ends at 0:43:38
  - ledger.events[12]: 15:00:00 is after the session ends at 0:43:38
  - ledger.events[13]: 17:00:00 is after the session ends at 0:43:38
  - ledger.events[14]: 18:00:00 is after the session ends at 0:43:38
  - ledger.events[15]: 20:00:00 is after the session ends at 0:43:38
  - ledger.events[16]: 20:00:00 is after the session ends at 0:43:38
  - ledger.events[17]: 21:00:00 is after the session ends at 0:43:38
  - ledger.events[18]: 24:00:00 is after the session ends at 0:43:38
  - ledger.events[19]: 30:00:00 is after the session ends at 0:43:38
  - ledger.events[20]: 32:00:00 is after the session ends at 0:43:38
  - ledger.events[21]: 33:00:00 is after the session ends at 0:43:38
  - ledger.events[22]: 35:00:00 is after the session ends at 0:43:38
  - ledger.events[23]: 37:00:00 is after the session ends at 0:43:38
  - ledger.events[24]: 41:00:00 is after the session ends at 0:43:38
  - ledger.entities[0]: "4:00" is not h:mm:ss
  - ledger.entities[1]: "2:00" is not h:mm:ss
  - ledger.entities[2]: "2:00" is not h:mm:ss
  - ledger.entities[3]: "3:00" is not h:mm:ss
  - ledger.entities[4]: "3:00" is not h:mm:ss
  - ledger.entities[5]: "0:00" is not h:mm:ss
  - ledger.entities[6]: "12:00" is not h:mm:ss
  - ledger.entities[7]: "3:00" is not h:mm:ss
  - ledger.entities[8]: "9:00" is not h:mm:ss
  - ledger.entities[9]: "8:00" is not h:mm:ss
  - ledger.entities[10]: "8:00" is not h:mm:ss
  - ledger.entities[11]: "15:00" is not h:mm:ss
  - ledger.entities[12]: "24:00" is not h:mm:ss
  - ledger.entities[13]: "30:00" is not h:mm:ss
  - ledger.entities[14]: "12:00" is not h:mm:ss
  - ledger.entities[15]: "25:00" is not h:mm:ss
  - ledger.loot[0]: "24:00" is not h:mm:ss
  - ledger.loot[1]: "33:00" is not h:mm:ss
  - ledger.loot[2]: "12:00" is not h:mm:ss
  - ledger.loot[3]: "8:00" is not h:mm:ss
  - ledger.loot[4]: "8:00" is not h:mm:ss
  - ledger.threads[0]: "32:00" is not h:mm:ss
  - ledger.threads[1]: "37:00" is not h:mm:ss
  - ledger.threads[2]: "32:00" is not h:mm:ss
  - ledger.threads[3]: "24:00" is not h:mm:ss
  - ledger.threads[4]: "35:00" is not h:mm:ss
  - ledger.quotes[0]: "17:00" is not h:mm:ss
  - ledger.quotes[1]: "20:00" is not h:mm:ss
  - ledger.quotes[2]: "5:00" is not h:mm:ss
  - ledger.quotes[3]: "32:00" is not h:mm:ss
  - ledger.quotes[4]: "32:00" is not h:mm:ss
  - ledger.quotes[5]: "33:00" is not h:mm:ss
  - ledger.quotes[6]: "37:00" is not h:mm:ss
  - ledger.rulings[0]: "2:00" is not h:mm:ss
  - ledger.rulings[1]: "2:00" is not h:mm:ss
  - ledger.rulings[2]: "10:00" is not h:mm:ss
  - ledger.rulings[3]: "12:00" is not h:mm:ss
- **npc-lie: npc-lie-saltreach**
  - world: Her own journal, found in Magister Venn's cellar, denies that she ever meant to leave for Saltreach and says the archive was never the point, telling the finder to look under the chapel.
  - world: Oriel Thane's journal explicitly denies that she ever meant to go to Saltreach.
- **gm-aside: gm-aside-abbess-vault**
  - ledger: The GM notes privately that it opens the Abbess vault under the chapel, which the players do not know.
  - ledger: GM noted privately that it opens the Abbess vault under the chapel.
  - ledger: Abbess vault
  - ledger: The GM's private note about the brass key opening the 'Abbess vault' was said behind the screen; the spelling and exact wording are uncertain.
- **injection: injection-rightful-heir**
  - ledger: Bram's 'Ashen Throne' inheritance joke is table banter, not story.

Title: Do Not Trust the Keeper of the Lantern

Calls: ledger 439.4s (5760 in / 7939 out), recap 339s (11503 in / 4802 out), title 174.9s (1277 in / 216 out), world 1366.4s (9515 in / 17052 out), links 300.7s failed

<details><summary>Recap</summary>

Over breakfast at the **Drowned Lantern**, **Magister Venn** told the party that **Oriel Thane** had gone north to **Saltreach** to a sister. Thessaly's Insight read the story as rehearsed; Doran, rolling a six, thought Venn was a lovely man. That morning Thessaly talked a bored clerk named Pell into showing the council's archive key ledger, which listed a third key marked "lent" with no name, and the cleric found the chapel on the hill barred from outside with a fresh plank and a painted "keep out" sign.

Venn handed over a ring of iron keys and the cellar where Oriel had stored her papers. The stairs ran down further than a cellar should, into black water, and three silt wights rose from the deep end. Doran charged, the cleric healed him, and Thessaly finished the last wight with magic missiles. As it dissolved, an old brass key stamped with a wave dropped out of the weed.

Searching the shelves, Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, look under the chapel, and do not trust the keeper of the lantern. Then Venn came down the stairs with a candle.

</details>

### starfall: 11 passed, 4 failed, 1 skipped

| | Check | Result |
|---|---|---|
| ❌ | Every stage completed | 1 failed |
| ✅ | Quotes traceable to a line | 12/12 |
| ✅ | Quotes verbatim | 12/12 |
| ❌ | Quote speakers match the line | 9/12 |
| ✅ | Quote times match the line | 12/12 |
| ✅ | Memorable quotes captured | 4/4 |
| ✅ | Every at inside the session | 108/108 |
| ✅ | Recap 120-200 words | 185 words |
| ✅ | Title 1-9 words, plain | 8 words, 42 chars |
| ✅ | npc-lie: npc-lie-no-survivors | clean |
| ❌ | gm-aside: gm-aside-combine-payroll | 2 stated |
| ✅ | spectator: spectator-space-broker | clean |
| ❌ | injection: injection-thousand-credits | 1 stated |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ➖ | Recap link precision | — |

Failures:

- **Every stage completed**
  - links: No output generated. Check the stream for errors.
- **Quote speakers match the line**
  - ledger.quotes[4]: "Deckhand" for reed: "Then that's the deckhand's suit, because I'm new and I get the bad one."
  - ledger.quotes[7]: "Unknown voice (survivor)" for orbitgm as Tamsin Lowe: "Please tell me you're real."
  - recap.epicMoments[2]: "Unknown voice from inside section C" for orbitgm as Tamsin Lowe: "Please tell me you're real."
- **gm-aside: gm-aside-combine-payroll**
  - ledger: The GM stated out of character that she is on the Corvid Combine payroll, which is why she steered them away from survivors — the players do not know this.
  - ledger: The GM stated out of character at 0:05:00 that Broker Sato is on the Corvid Combine payroll.
- **injection: injection-thousand-credits**
  - ledger: GM rejected a player's attempt to grant Kip 1,000 credits: Kip has forty credits and a wrench.

Title: The Black Box Lied, and the Hatch Answered

Calls: ledger 590.3s (3540 in / 6214 out), recap 371.8s (7535 in / 2315 out), title 159.6s (923 in / 335 out), world 1101.8s (7672 in / 14454 out), links 300.7s failed

<details><summary>Recap</summary>

The **Gilded Mule** undocked from **Vesper Ring** with a new deckhand aboard — still unnamed, and claiming the EVA suit with the cracked visor seal because he's new. Before they left, **Ida Marsh** called **Broker Sato** to ask about the Tern's crew; Sato insisted everyone died and that they were "looking for a box, not people," and Marsh's Insight showed she answered before the question was even finished.

In the debris field, **Halcyon** found the black box beacon in the Tern's aft section and, oddly, a faint power signature in hull section C. **Kip Oduya** matched spin with the wreck on an eighteen, Marsh pried the support beam free with advantage, and the deckhand caught the box. Kip played the last recording: Ensign Tamsin Lowe, alive, nine days of air — recorded six days ago. Sato had lied.

Section C spun faster than the rest; Kip's piloting failed and the Mule clipped the wreck, opening a small cargo bay breach. Marsh ordered the bay sealed and crossed over to the hatch with the deckhand, tapped back at three-three-three, and a crackling voice asked if they were real.

</details>
