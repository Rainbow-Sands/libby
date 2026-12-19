# Eval run: long-session-qwen4-v2

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 7ec4fefbfcfe on DanielPower/libby-eval-long-session
- Re-scored without a model call under the final fixture and checks at 0654342; the run itself was made at 7ec4fef, which is b60b1b2 since the branch was rebased on main
- Run at: 2026-12-19T16:16:37.209Z
- Repeats per fixture: 3
- Stages called: ledger, recap; left out: title, world, links
- Request timeout: 1800s; retries per call: 2
- Checks passed: 30/39 across all repeats

### drowned-bell: 10 (9–11) of 13 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ❌ | ❌ | 1/3 (varies) |
| Memorable quotes captured | ❌ | ❌ | ❌ | 0/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ❌ | ❌ | ✅ | 1/3 (varies) |
| Title 1-9 words, plain | ➖ | ➖ | ➖ | skipped |
| Title doesn't repeat an earlier one | ➖ | ➖ | ➖ | skipped |
| Established page names kept | ➖ | ➖ | ➖ | skipped |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ➖ | ➖ | ➖ | skipped |
| Key events in the ledger, every hour | ✅ | ✅ | ✅ | 3/3 |
| Top events in the recap paragraph, every hour | ✅ | ✅ | ❌ | 2/3 (varies) |
| Middle hours keep up in the ledger | ✅ | ✅ | ✅ | 3/3 |
| Middle hours keep up in the recap | ✅ | ✅ | ❌ | 2/3 (varies) |

#### drowned-bell: key events by hour, pooled over 3 runs

| Hour | Key events | Ledger events & threads | Ledger new entities & loot | Ledger quotes | Ledger, all | Recap paragraph, top events |
|---|---|---|---|---|---|---|
| 1 (0:00:00–1:00:00) | 7 | 12/12 (100%) | 6/6 (100%) | 0/3 (0%) | 18/21 (86%) | 9/12 (75%) |
| 2 (1:00:00–2:00:00) | 5 | 9/9 (100%) | 3/3 (100%) | 3/3 (100%) | 15/15 (100%) | 8/12 (67%) |
| 3 (2:00:00–3:00:00) | 6 | 12/12 (100%) | 3/3 (100%) | 3/3 (100%) | 18/18 (100%) | 7/12 (58%) |
| 4 (3:00:00–4:03:49) | 5 | 9/9 (100%) | 3/3 (100%) | 3/3 (100%) | 15/15 (100%) | 6/12 (50%) |

- Ledger: middle hours 33/33 (100%), first and last 33/36 (92%) (+8 points)
- Recap: middle hours 15/24 (63%), first and last 15/24 (63%) (+0 points)

<details><summary>r1: 11 passed, 2 failed. Title: (none)</summary>

Calls: ledger 1260.6s (62610 in / 20839 out); recap 439.6s (75369 in / 5807 out)

Failures:

- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."

Recap:

Two days up the coast road brought the party to **Hollowmere**, a fog-bound village where a bell rings over water with no ship in sight. At the **Drowned Lantern**, barkeep **Marla Venn** named the man with the eel tattoo as **Captain Rusk** of the *Gray Widow* and warned of the **Tidecallers**, sea cultists in blue cords. Pip's botched pickpocket of a sailor named Gorrin started a bar brawl; afterwards **Sergeant Oda Pell** said she could not touch Rusk without proof, and Tobin begged them to find his sister Wren, the sixth child taken near the old lighthouse.

Listening at the Gray Widow's cabin window they heard a hooded priestess demand the last child at the new moon. The fight that followed ended with Thorin's critical axe blow, Rusk tied to a chair, and a waterlogged ledger of payments signed "E. Marsh" — **Councillor Edwin Marsh**, who wept that the Tidecallers had taken his daughter Elsie.

Past giant crabs and a hidden smugglers' stair, **Old Tamsin** posed a riddle (the tide) and vanished, leaving a key to the caves. Below the lighthouse Pip cut the children free and jammed the **silver key** into the drowned bell's crown, silencing it; **High Tide Seraphine** leapt into a green-lit door in the pool. All six children came home at sunrise, and the party hit level five.

</details>
<details><summary>r2: 10 passed, 3 failed. Title: (none)</summary>

Calls: ledger 1244.5s (62610 in / 20339 out); recap 476.5s (74851 in / 6272 out)

Failures:

- **Quote times match the line** (25/27)
  - ledger.quotes[1]: 0:00:33 for a line at 0:18:54: "It is a fishing village, dwarf. We have fish, or fish soup, or fish pie."
  - ledger.quotes[20]: 0:50:04 for a line at 0:30:08: "A ghost. Great. Love that. Totally fine."
- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."

Recap:

Two days up the coast road, the party saw **Hollowmere** below in fog, a bell ringing over water with no ship in sight. At the **Drowned Lantern**, innkeeper **Marla Venn** named the eel-tattooed buyer as **Captain Rusk** and warned of the **Tidecallers**, the sea cult behind the village's missing children. Pip's botched pickpocket started a bar brawl; afterwards **Sergeant Oda Pell** traded answers for theirs and admitted six children had vanished near the old lighthouse.

Aboard Rusk's ship the *Gray Widow* they overheard a hooded priestess demand the last child at the new moon, then fought a water elemental and the crew. Rusk broke, naming the sea caves under the lighthouse and **High Tide Seraphine**. A waterlogged ledger in his cabin showed payments signed "E. Marsh" — **Councillor Edwin Marsh**, whose own daughter had been taken.

At the lighthouse, **Old Tamsin** gave them a riddle, a cellar key, and vanished. Below, past a spear trap and a drowned tunnel, they found the **drowned bell** and six living children. Pip turned the silver key in a hidden keyhole, silencing the bell and sinking the thing it summoned; Seraphine escaped into the pool. Marsh's reward arrived a week later; the party reached level five.

</details>
<details><summary>r3: 9 passed, 4 failed. Title: (none)</summary>

Calls: ledger 706.7s (62610 in / 21712 out); recap 361s (76527 in / 9491 out)

Failures:

- **Quote times match the line** (27/28)
  - ledger.quotes[24]: 0:50:04 for a line at 0:30:08: "A ghost. Great. Love that. Totally fine."
- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."
- **Top events in the recap paragraph, every hour** (10/16, lowest hour 3: 1/4)
  - hour 2 item whalebone-compass: Thorin takes a whalebone compass from Rusk's cabin that points out to sea
  - hour 3 event giant-crabs: Giant crabs ambush the party on the beach below the cliff path
  - hour 3 quest tide-riddle: Lyra answers Tamsin's riddle (the tide) and Tamsin opens the trapdoor to the caves
  - hour 3 event tamsin-vanishes: Old Tamsin vanishes and her cottage is empty, as if no one had lived there for years
  - hour 4 death brannoc-down: Brannoc falls unconscious to Seraphine's spell and Thorin brings him back with a potion
  - hour 4 item manta-cloak: The reward arrives: 500 gold and the Cloak of the Manta Ray, which Pip takes
- **Middle hours keep up in the recap** (middle 4/8 (50%), ends 6/8 (75%))
  - The middle hours are 25 points below the first and last, 2 events short

Recap:

The party reached **Hollowmere**, a fog-bound village where a bell rang over the water with no ship in sight. At the **Drowned Lantern**, barmaid Marla Venn named the eel-tattooed buyer: **Captain Rusk** of the *Gray Widow*, a debtor of the **Tidecallers**. Pip's botched pickpocket of a blue-corded sailor started a bar brawl. Brannoc healed Tobin, a fisherman begging them to find his sister Wren, the sixth child taken near the old lighthouse.

That night they listened at Rusk's cabin door and heard High Tide Seraphine promise **Mother Brine** the last child. They fought Rusk's crew and a water elemental, then handed Rusk alive to Sergeant Oda Pell. Rusk broke, naming the sea caves beneath the lighthouse. His waterlogged ledger led to **Councillor Edwin Marsh**, who confessed he had paid Rusk to buy back his own daughter Elsie.

Guided by **Old Tamsin**'s riddle they went down into the caves and found six living children in a cage. Pip freed them and jammed the **silver key** into the drowned bell's hidden keyhole, silencing it and sinking the thing in the pool. Seraphine leapt into the water and escaped. Marsh's reward arrived a week later; the party hit level five.

</details>
