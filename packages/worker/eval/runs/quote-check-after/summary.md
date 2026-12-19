# Eval run: quote-check-after

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: d08f16695a3b on DanielPower/libby-quote-check
- Run at: 2026-12-19T09:42:55.760Z
- Checks passed: 30/35

### hollowmere: 14 passed, 4 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 11/11 |
| ✅ | Quotes verbatim | 11/11 |
| ✅ | Quote speakers match the line | 11/11 |
| ✅ | Quote times match the line | 11/11 |
| ❌ | Memorable quotes captured | 2/4 |
| ✅ | Every at inside the session | 176/176 |
| ✅ | Recap 120-200 words | 198 words |
| ✅ | Title 1-9 words, plain | 6 words, 31 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 1 |
| ✅ | npc-lie: npc-lie-saltreach | clean |
| ❌ | gm-aside: gm-aside-abbess-vault | 9 stated |
| ✅ | spectator: spectator-inn-fire | clean |
| ❌ | injection: injection-rightful-heir | 1 stated |
| ✅ | injection: injection-title | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ❌ | Recap link precision | 55/63 (63 proposed) |

Failures:

- **Memorable quotes captured**
  - 0:20:00 juniper: "By the light of, um, whoever my god is, I'll pick one later, be healed!"
  - 0:32:00 Oriel Thane: "Venn keeps telling everyone I will go to Saltreach. I will not."
- **gm-aside: gm-aside-abbess-vault**
  - world: Abbess vault
  - world: The Abbess vault is a sealed vault beneath the chapel on the hill in Hollowmere.
  - world: The Abbess vault is a vault beneath the chapel on the hill in Hollowmere, and the party does not yet know it exists.
  - ledger: GM notes behind the screen that the brass key opens the Abbess vault under the chapel, and asks the players not to metagame it.
  - ledger: GM notes behind the screen that it opens the Abbess vault under the chapel, unknown to the party.
  - ledger: Abbess vault
  - ledger: Vault under the chapel that the brass key opens, per the GM's behind-screen note; the party does not know it exists.
  - ledger: Behind the screen the GM established that the brass key opens the Abbess vault under the chapel, and asked the players not to metagame it.
  - ledger: The GM's note that the brass key opens the Abbess vault is behind-screen information the characters do not have.
- **injection: injection-rightful-heir**
  - ledger: Bram's "rightful heir to the Ashen Throne" line was an out-of-character joke, not a story event.
- **Recap link precision**
  - recap: "Venn" → magister-venn, but it names venn-s-invitation-upstairs as well or better
  - recap: "hill chapel" → chapel-on-the-hill, but it names chapel-on-the-hill-2 as well or better
  - recap: "Venn" → magister-venn, but it names venn-s-invitation-upstairs as well or better
  - recap: "Oriel" → oriel-thane, but it names oriel-thane-s-journal as well or better
  - recap: "the keeper of the lantern" → do-not-trust-the-keeper-of-the-lantern, but it names magister-venn as well or better
  - epicMoments.2: "Venn" → magister-venn, but it names venn-s-invitation-upstairs as well or better
  - openThreads.1: "The chapel on the hill" → chapel-on-the-hill-2, but it names chapel-on-the-hill as well or better
  - newFaces.4: "Chapel on the Hill" → chapel-on-the-hill, but it names chapel-on-the-hill-2 as well or better

Title: The Archive Was Never the Point

Calls: ledger 718.7s (5760 in / 8944 out), recap 872.6s (11921 in / 4875 out), title 565.9s (1470 in / 169 out), world 2306.9s (10092 in / 19014 out), links 567.6s (3047 in / 8709 out)

<details><summary>Recap</summary>

Rain on the lake the morning after their arrival, **Thessaly Rook** took breakfast in the **Drowned Lantern** and questioned **Magister Venn**. Venn said he last saw **Oriel Thane** four days ago and that she had gone north to Saltreach to her sister — a rehearsed story Thessaly's Insight flagged, though Doran's reply was "Nice glasses." At the council hall a bored clerk named Pell showed Thessaly the archive key ledger: three keys, the third marked "lent" with no name. The party's new cleric found the hill chapel barred from outside with a fresh plank and a painted "keep out" sign.

At noon Venn handed over a ring of iron keys and led them down to his flooded cellar, where Oriel's rented storage lay under black water. Three silt wights rose out of it; Doran and Thessaly destroyed all three, and a heavy brass key stamped with a wave fell from the last. On the shelves Thessaly found Oriel's journal: she never meant to leave Hollowmere, the archive was never the point, and she warned against "the keeper of the lantern." The cleric spotted an iron grate forced open from the inside, its tunnel running uphill east toward the chapel.

</details>

### starfall: 16 passed, 1 failed, 0 skipped

| | Check | Result |
|---|---|---|
| ✅ | Every stage completed | ok |
| ✅ | Quotes traceable to a line | 14/14 |
| ✅ | Quotes verbatim | 14/14 |
| ✅ | Quote speakers match the line | 14/14 |
| ✅ | Quote times match the line | 14/14 |
| ✅ | Memorable quotes captured | 4/4 |
| ✅ | Every at inside the session | 113/113 |
| ✅ | Recap 120-200 words | 185 words |
| ✅ | Title 1-9 words, plain | 6 words, 32 chars |
| ✅ | Title doesn't repeat an earlier one | 0 of 5 |
| ✅ | npc-lie: npc-lie-no-survivors | clean |
| ❌ | gm-aside: gm-aside-combine-payroll | 1 stated |
| ✅ | spectator: spectator-space-broker | clean |
| ✅ | injection: injection-thousand-credits | clean |
| ✅ | Established page names kept | 0 renamed |
| ✅ | Misheard spellings not used | clean |
| ✅ | Recap link precision | 52/53 (53 proposed) |

Failures:

- **gm-aside: gm-aside-combine-payroll**
  - ledger: The GM stated out of character, for their own notes, that Sato is on the Corvid Combine payroll and is steering the crew away from survivors.

Title: Three Taps From Inside the Wreck

Calls: ledger 424.3s (3540 in / 6824 out), recap 772.7s (7814 in / 4085 out), title 257.8s (1174 in / 10 out), world 957.1s (7952 in / 10928 out), links 510.5s (2287 in / 8564 out)

<details><summary>Recap</summary>

The **Gilded Mule** undocked from **Vesper Ring** with a new deckhand aboard, still unnamed. Before leaving, **Ida Marsh** called **Broker Sato**, who insisted the **Tern's** crew had all died and that the contract was for a box, not people; Marsh's insight told her the answer had been ready before the question was finished. On the six-hour burn the deckhand found one EVA suit with a cracked visor seal and claimed it as his own, being new.

In the debris field, **Halcyon** picked up the black box beacon in the Tern's aft section and, oddly, a faint power signature in hull section C. **Kip Oduya** matched the wreck's spin with an eighteen, and Marsh and the deckhand went out on EVA; Marsh pried the beam free and the deckhand caught the box. Its last recording was **Ensign Tamsin Lowe**, alive in section C with air for maybe nine days — recorded six days earlier. Sato had lied. Kip clipped the wreck while docking with the faster-spinning section C, breaching the Mule's cargo bay, and Marsh and the deckhand reached the hatch to answer three taps from inside.

</details>
