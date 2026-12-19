# Eval run: long-session-qwen4

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 23efa0142e7b on DanielPower/libby-eval-long-session
- Run at: 2026-12-19T14:34:35.222Z
- Repeats per fixture: 3
- Stages called: ledger, recap; left out: title, world, links
- Request timeout: 1800s; retries per call: 2
- Checks passed: 35/39 across all repeats

### drowned-bell: 11.7 (11–12) of 13 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ❌ | ❌ | ✅ | 1/3 (varies) |
| Memorable quotes captured | ❌ | ✅ | ✅ | 2/3 (varies) |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Recap 120-200 words | ✅ | ✅ | ❌ | 2/3 (varies) |
| Title 1-9 words, plain | ➖ | ➖ | ➖ | skipped |
| Title doesn't repeat an earlier one | ➖ | ➖ | ➖ | skipped |
| Established page names kept | ➖ | ➖ | ➖ | skipped |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ➖ | ➖ | ➖ | skipped |
| Key events in the ledger, every hour | ✅ | ✅ | ✅ | 3/3 |
| Top events in the recap, every hour | ✅ | ✅ | ✅ | 3/3 |
| Middle hours keep up in the ledger | ✅ | ✅ | ✅ | 3/3 |
| Middle hours keep up in the recap | ✅ | ✅ | ✅ | 3/3 |

#### drowned-bell: key events by hour, pooled over 3 runs

| Hour | Key events | Ledger events & threads | Ledger entities & loot | Ledger quotes | Ledger, own section | Ledger, anywhere | Recap, top events |
|---|---|---|---|---|---|---|---|
| 1 (0:00:00–1:00:00) | 5 | 6/6 (100%) | 6/6 (100%) | 2/3 (67%) | 14/15 (93%) | 14/15 (93%) | 6/6 (100%) |
| 2 (1:00:00–2:00:00) | 5 | 9/9 (100%) | 3/3 (100%) | 3/3 (100%) | 15/15 (100%) | 15/15 (100%) | 6/6 (100%) |
| 3 (2:00:00–3:00:00) | 5 | 9/9 (100%) | 3/3 (100%) | 3/3 (100%) | 15/15 (100%) | 15/15 (100%) | 6/6 (100%) |
| 4 (3:00:00–4:03:49) | 5 | 9/9 (100%) | 3/3 (100%) | 3/3 (100%) | 15/15 (100%) | 15/15 (100%) | 6/6 (100%) |

- Ledger: middle hours 30/30 (100%), first and last 29/30 (97%) (+3 points)
- Recap: middle hours 12/12 (100%), first and last 12/12 (100%) (+0 points)

<details><summary>r1: 11 passed, 2 failed. Title: (none)</summary>

Calls: ledger 1262.7s (62713 in / 20280 out); recap 371.6s (75343 in / 4526 out)

Failures:

- **Quote times match the line** (25/26)
  - ledger.quotes[0]: 0:00:33 for a line at 0:18:54: "It is a fishing village, dwarf. We have fish, or fish soup, or fish pie."
- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."

Recap:

The party reached **Hollowmere** through fog, with a bell ringing over water where no ship sat. At the **Drowned Lantern**, **Marla Venn** named the eel-tattooed buyer as **Captain Rusk** and warned of the **Tidecallers**, a sea cult whose blue-corded members had come with a good catch and missing children. Pip's botched pickpocket of the sailor **Gorrin** started a nine-round bar brawl the party won; **Sergeant Oda Pell** took their apology, and Brannoc healed a wounded fisherman, **Tobin**, who begged them to find his sister **Wren**.

Eavesdropping aboard the **Gray Widow**, they heard a hooded priestess demand the last child at the new moon. A fight with Rusk and a water elemental ended with Rusk tied to a chair, then handed to Pell. His waterlogged ledger pointed to **Councillor Edwin Marsh**, who confessed the Tidecallers had taken his daughter **Elsie**.

**Old Tamsin** at the lighthouse gave them a riddle — the answer was the tide — and a cellar stair into the sea caves. Pip freed six children and jammed the **silver key** into the drowned bell's hidden keyhole, silencing it; **High Tide Seraphine** vanished into a glowing pool. The party hit level five.

</details>
<details><summary>r2: 12 passed, 1 failed. Title: (none)</summary>

Calls: ledger 1366.5s (62713 in / 21551 out); recap 389.3s (76160 in / 4470 out)

Failures:

- **Quote times match the line** (33/34)
  - ledger.quotes[0]: 0:00:33 for a line at 0:18:54: "It is a fishing village, dwarf. We have fish, or fish soup, or fish pie."

Recap:

After two days on the coast road the party reached **Hollowmere**, where **Marla Venn** of the Drowned Lantern named the eel-tattooed buyer as **Captain Rusk** of the Gray Widow. A botched pickpocket attempt on the sailor Gorrin started a bar brawl that Sergeant Oda Pell had to break up; Brannoc healed her injured fisherman Tobin and took up his plea to find his sister Wren, one of six children taken near the old lighthouse.

Eavesdropping outside Rusk's cabin, the party heard the Tidecallers' high priestess demand the last child at the new moon. They boarded the ship, fought a water elemental, and captured Rusk, who named the sea caves beneath the lighthouse and **High Tide Seraphine**. Rusk's waterlogged ledger led to Councillor Edwin Marsh, who confessed he had been paying Rusk to keep the council quiet about his own daughter Elsie.

Climbing the smugglers' path, the party met Old Tamsin, solved her riddle, and descended into the caves. Pip freed the six children and turned the silver key in the drowned bell's hidden keyhole, silencing it; Seraphine fled into a green-lit door in the water. A week later Marsh's reward arrived and the whole party reached level five.

</details>
<details><summary>r3: 12 passed, 1 failed. Title: (none)</summary>

Calls: ledger 1366.8s (62713 in / 21248 out); recap 389.2s (75755 in / 4302 out)

Recap:

Two days up the coast road, the party reached **Hollowmere** and heard a bell ringing over the fog with no ship in sight. In the **Drowned Lantern**, **Marla Venn** named the eel-tattooed buyer as **Captain Rusk** of the *Gray Widow* and warned of the **Tidecallers**. Pip's botched pickpocket of the sailor Gorrin started a bar brawl that **Sergeant Oda Pell** had to clean up; Brannoc healed Tobin and heard of his sister Wren, one of six children taken near the old lighthouse.

Eavesdropping aboard the Gray Widow, they heard a hooded priestess demand "the last child" for **Mother Brine** at the new moon. A water elemental and Rusk's crew attacked; Thorin's critical felled the captain, who broke and named the sea caves and **High Tide Seraphine**. Rusk's ledger pointed to **Councillor Edwin Marsh**, who confessed the cult had taken his daughter Elsie. **Old Tamsin** at the lighthouse gave them a riddle, a key and a warning about the silver key, then vanished.

In the caves Pip freed the six children and jammed the silver key into the drowned bell, silencing it. Seraphine leapt into the pool, vowing Mother Brine would remember them. The party walked home at sunrise and reached level five.

</details>
