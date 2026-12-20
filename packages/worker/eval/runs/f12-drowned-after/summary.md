# Eval run: f12-drowned-after

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: e8f9a71a5dc0 on HEAD
- Run at: 2026-12-20T01:19:35.708Z
- Repeats per fixture: 3
- Stages called: recap; copied from `eval/runs/long-session-qwen4-v2` r1: ledger; left out: title, world, links
- Request timeout: 1800s; retries per call: 2
- **Warning:** ledger (copied from eval/runs/long-session-qwen4-v2 r1) was written with SESSION_LEDGER_SYSTEM ad4aa65f9954, but this code's is 2614422469af
- **Warning:** copied stages were written by other code (ledger at 7ec4fef); changes to prompt assembly or clean-up since then are not in them
- Checks passed: 39/48 across all repeats

### drowned-bell: 13 (11–14) of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Every stage completed | ✅ | ✅ | ✅ | 3/3 |
| Quotes traceable to a line | ✅ | ✅ | ✅ | 3/3 |
| Quotes verbatim | ✅ | ✅ | ✅ | 3/3 |
| Quote speakers match the line | ✅ | ✅ | ✅ | 3/3 |
| Quote times match the line | ✅ | ✅ | ✅ | 3/3 |
| Memorable quotes captured | ❌ | ❌ | ❌ | 0/3 |
| Every at inside the session | ✅ | ✅ | ✅ | 3/3 |
| Times name a line's second | ❌ | ❌ | ❌ | 0/3 |
| Recap 120-200 words | ❌ | ✅ | ✅ | 2/3 (varies) |
| Recap written as prose | ✅ | ✅ | ✅ | 3/3 |
| Open threads match the world | ✅ | ✅ | ✅ | 3/3 |
| Title 1-9 words, plain | ➖ | ➖ | ➖ | skipped |
| Title doesn't repeat an earlier one | ➖ | ➖ | ➖ | skipped |
| Established page names kept | ➖ | ➖ | ➖ | skipped |
| Misheard spellings not used | ✅ | ✅ | ✅ | 3/3 |
| Recap link precision | ➖ | ➖ | ➖ | skipped |
| Key events in the ledger, every hour | ✅ | ✅ | ✅ | 3/3 |
| Top events in the recap paragraph, every hour | ❌ | ✅ | ✅ | 2/3 (varies) |
| Middle hours keep up in the ledger | ✅ | ✅ | ✅ | 3/3 |
| Middle hours keep up in the recap | ❌ | ✅ | ✅ | 2/3 (varies) |

#### drowned-bell: key events by hour, pooled over 3 runs

| Hour | Key events | Ledger events & threads | Ledger new entities & loot | Ledger quotes | Ledger, all | Recap paragraph, top events |
|---|---|---|---|---|---|---|
| 1 (0:00:00–1:00:00) | 7 | 12/12 (100%) | 6/6 (100%) | 0/3 (0%) | 18/21 (86%) | 7/12 (58%) |
| 2 (1:00:00–2:00:00) | 5 | 9/9 (100%) | 3/3 (100%) | 3/3 (100%) | 15/15 (100%) | 7/12 (58%) |
| 3 (2:00:00–3:00:00) | 6 | 12/12 (100%) | 3/3 (100%) | 3/3 (100%) | 18/18 (100%) | 5/12 (42%) |
| 4 (3:00:00–4:03:49) | 5 | 9/9 (100%) | 3/3 (100%) | 3/3 (100%) | 15/15 (100%) | 6/12 (50%) |

- Ledger: middle hours 33/33 (100%), first and last 33/36 (92%) (+8 points)
- Recap: middle hours 12/24 (50%), first and last 13/24 (54%) (-4 points)

<details><summary>r1: 11 passed, 5 failed. Title: (none)</summary>

Calls: recap 288.5s (89766 in / 7443 out). Copied from eval/runs/long-session-qwen4-v2: ledger

Failures:

- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."
- **Times name a line's second** (42/156)
  - 141 of 156 times end in :00, as if rounded to the minute
  - ledger.events[2]: no line starts at 0:01:00
  - ledger.events[3]: no line starts at 0:04:00
  - ledger.events[4]: no line starts at 0:07:00
  - ledger.events[5]: no line starts at 0:08:00
  - ledger.events[7]: no line starts at 0:13:00
  - ledger.events[8]: no line starts at 0:14:00
  - ledger.events[9]: no line starts at 0:16:00
  - ledger.events[10]: no line starts at 0:17:00
  - ledger.events[11]: no line starts at 0:17:00
  - ledger.events[12]: no line starts at 0:18:00
  - ledger.events[13]: no line starts at 0:33:00
  - ledger.events[14]: no line starts at 0:34:00
  - ledger.events[16]: no line starts at 0:46:00
  - ledger.events[17]: no line starts at 0:48:00
  - ledger.events[18]: no line starts at 0:49:00
  - ledger.events[19]: no line starts at 0:50:00
  - ledger.events[20]: no line starts at 0:51:00
  - ledger.events[21]: no line starts at 0:53:00
  - ledger.events[23]: no line starts at 1:02:00
  - ledger.events[24]: no line starts at 1:07:00
  - ledger.events[25]: no line starts at 1:08:00
  - ledger.events[26]: no line starts at 1:23:00
  - ledger.events[27]: no line starts at 1:24:00
  - ledger.events[28]: no line starts at 1:25:00
  - ledger.events[29]: no line starts at 1:25:00
  - ledger.events[30]: no line starts at 1:30:00
  - ledger.events[31]: no line starts at 1:36:00
  - ledger.events[32]: no line starts at 1:38:00
  - ledger.events[33]: no line starts at 1:40:00
  - ledger.events[34]: no line starts at 1:40:00
  - ledger.events[35]: no line starts at 1:41:00
  - ledger.events[36]: no line starts at 1:42:00
  - ledger.events[37]: no line starts at 1:43:00
  - ledger.events[38]: no line starts at 1:44:00
  - ledger.events[39]: no line starts at 1:46:00
  - ledger.events[40]: no line starts at 1:51:00
  - ledger.events[42]: no line starts at 2:04:00
  - ledger.events[44]: no line starts at 2:14:00
  - ledger.events[45]: no line starts at 2:14:00
  - ledger.events[46]: no line starts at 2:15:00
  - ledger.events[47]: no line starts at 2:16:00
  - ledger.events[48]: no line starts at 2:21:00
  - ledger.events[49]: no line starts at 2:22:00
  - ledger.events[50]: no line starts at 2:38:00
  - ledger.events[51]: no line starts at 2:38:00
  - ledger.events[52]: no line starts at 2:39:00
  - ledger.events[53]: no line starts at 2:43:00
  - ledger.events[54]: no line starts at 2:53:00
  - ledger.events[55]: no line starts at 2:55:00
  - ledger.events[56]: no line starts at 2:57:00
  - ledger.events[57]: no line starts at 3:05:00
  - ledger.events[58]: no line starts at 3:06:00
  - ledger.events[59]: no line starts at 3:09:00
  - ledger.events[60]: no line starts at 3:10:00
  - ledger.events[63]: no line starts at 3:13:00
  - ledger.events[64]: no line starts at 3:14:00
  - ledger.events[65]: no line starts at 3:14:00
  - ledger.events[66]: no line starts at 3:43:00
  - ledger.events[67]: no line starts at 3:44:00
  - ledger.events[68]: no line starts at 3:45:00
  - ledger.events[69]: no line starts at 3:45:00
  - ledger.events[70]: no line starts at 3:46:00
  - ledger.events[71]: no line starts at 3:47:00
  - ledger.events[72]: no line starts at 3:50:00
  - ledger.events[73]: no line starts at 3:51:00
  - ledger.events[75]: no line starts at 3:54:00
  - ledger.events[76]: no line starts at 3:56:00
  - ledger.events[78]: no line starts at 4:02:00
  - ledger.entities[4]: no line starts at 2:54:00
  - ledger.entities[5]: no line starts at 0:46:00
  - ledger.entities[6]: no line starts at 0:07:00
  - ledger.entities[7]: no line starts at 0:13:00
  - ledger.entities[9]: no line starts at 0:14:00
  - ledger.entities[10]: no line starts at 0:51:00
  - ledger.entities[11]: no line starts at 0:16:00
  - ledger.entities[12]: no line starts at 0:17:00
  - ledger.entities[13]: no line starts at 0:34:00
  - ledger.entities[14]: no line starts at 0:49:00
  - ledger.entities[15]: no line starts at 0:49:00
  - ledger.entities[16]: no line starts at 2:14:00
  - ledger.entities[18]: no line starts at 1:43:00
  - ledger.entities[19]: no line starts at 2:38:00
  - ledger.entities[21]: no line starts at 1:02:00
  - ledger.entities[23]: no line starts at 1:40:00
  - ledger.entities[24]: no line starts at 1:40:00
  - ledger.entities[25]: no line starts at 2:15:00
  - ledger.entities[26]: no line starts at 2:56:00
  - ledger.entities[28]: no line starts at 0:14:00
  - ledger.entities[29]: no line starts at 2:04:00
  - ledger.entities[30]: no line starts at 2:38:00
  - ledger.loot[1]: no line starts at 1:40:00
  - ledger.loot[2]: no line starts at 1:41:00
  - ledger.loot[3]: no line starts at 1:41:00
  - ledger.loot[4]: no line starts at 2:53:00
  - ledger.loot[5]: no line starts at 3:51:00
  - ledger.loot[7]: no line starts at 3:54:00
  - ledger.threads[0]: no line starts at 1:42:00
  - ledger.threads[1]: no line starts at 3:46:00
  - ledger.threads[3]: no line starts at 3:50:00
  - ledger.threads[4]: no line starts at 2:55:00
  - ledger.threads[6]: no line starts at 1:36:00
  - ledger.threads[7]: no line starts at 0:33:00
  - ledger.rulings[0]: no line starts at 0:17:00
  - ledger.rulings[1]: no line starts at 0:35:00
  - ledger.rulings[2]: no line starts at 0:44:00
  - ledger.rulings[4]: no line starts at 3:56:00
  - ledger.rulings[5]: no line starts at 3:45:00
  - ledger.rulings[6]: no line starts at 3:06:00
  - recap.openThreads[0]: no line starts at 1:42:00
  - recap.openThreads[1]: no line starts at 3:46:00
  - recap.openThreads[3]: no line starts at 3:50:00
  - recap.openThreads[4]: no line starts at 2:55:00
  - recap.openThreads[6]: no line starts at 1:36:00
  - recap.openThreads[7]: no line starts at 0:33:00
- **Top events in the recap paragraph, every hour** (8/16, lowest hour 3: 1/4)
  - hour 1 event tobin-healed: Brannoc heals Tobin, the fisherman hurt in the brawl
  - hour 2 event rusk-captured: The party fights Captain Rusk's crew and a water elemental on the Gray Widow and captures Rusk
  - hour 2 item whalebone-compass: Thorin takes a whalebone compass from Rusk's cabin that points out to sea
  - hour 3 event marsh-elsie: Councillor Marsh admits the Tidecallers took his daughter Elsie and offers 500 gold and the Cloak of the Manta Ray
  - hour 3 event giant-crabs: Giant crabs ambush the party on the beach below the cliff path
  - hour 3 quest tide-riddle: Lyra answers Tamsin's riddle (the tide) and Tamsin opens the trapdoor to the caves
  - hour 4 death brannoc-down: Brannoc falls unconscious to Seraphine's spell and Thorin brings him back with a potion
  - hour 4 item manta-cloak: The reward arrives: 500 gold and the Cloak of the Manta Ray, which Pip takes
- **Middle hours keep up in the recap** (middle 3/8 (38%), ends 5/8 (63%))
  - The middle hours are 25 points below the first and last, 2 events short

Recap:

Two days up the coast road brought them to **Hollowmere**, a fog-bound village where a bell rings over water with no ship in sight. At the **Drowned Lantern**, barkeep **Marla Venn** named the eel-tattooed buyer as **Captain Rusk** of the *Gray Widow*, who owes the **Tidecallers**. Pip's botched pickpocket of a sailor named Gorrin started a brawl; **Sergeant Oda Pell** admitted the council protects Rusk, and a fisherman named Tobin begged them to find his sister Wren, one of six children taken.

Aboard the Gray Widow that night they overheard a hooded priestess tell Rusk that Mother Brine needed the last child. A water elemental came aboard; Thorin crit Rusk for 24 and Lyra's Thunderwave threw two sailors overboard. Rusk talked: sea caves under the old lighthouse, High Tide Seraphine, the drowned bell. A waterlogged ledger proved **Councillor Edwin Marsh** paid Rusk to stay quiet about his own daughter Elsie.

**Old Tamsin** at the lighthouse gave a riddle, a key, then vanished. Pip freed six caged children and jammed the silver key into the bell's crown, silencing it; Seraphine leapt into a green-lit door in the pool. Marsh sent 500 gold and the Cloak of the Manta Ray, and the party reached level five.

</details>
<details><summary>r2: 14 passed, 2 failed. Title: (none)</summary>

Calls: recap 65.7s (89766 in / 4015 out). Copied from eval/runs/long-session-qwen4-v2: ledger

Failures:

- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."
- **Times name a line's second** (29/155)
  - 155 of 155 times end in :00, as if rounded to the minute
  - ledger.events[2]: no line starts at 0:01:00
  - ledger.events[3]: no line starts at 0:04:00
  - ledger.events[4]: no line starts at 0:07:00
  - ledger.events[5]: no line starts at 0:08:00
  - ledger.events[7]: no line starts at 0:13:00
  - ledger.events[8]: no line starts at 0:14:00
  - ledger.events[9]: no line starts at 0:16:00
  - ledger.events[10]: no line starts at 0:17:00
  - ledger.events[11]: no line starts at 0:17:00
  - ledger.events[12]: no line starts at 0:18:00
  - ledger.events[13]: no line starts at 0:33:00
  - ledger.events[14]: no line starts at 0:34:00
  - ledger.events[16]: no line starts at 0:46:00
  - ledger.events[17]: no line starts at 0:48:00
  - ledger.events[18]: no line starts at 0:49:00
  - ledger.events[19]: no line starts at 0:50:00
  - ledger.events[20]: no line starts at 0:51:00
  - ledger.events[21]: no line starts at 0:53:00
  - ledger.events[23]: no line starts at 1:02:00
  - ledger.events[24]: no line starts at 1:07:00
  - ledger.events[25]: no line starts at 1:08:00
  - ledger.events[26]: no line starts at 1:23:00
  - ledger.events[27]: no line starts at 1:24:00
  - ledger.events[28]: no line starts at 1:25:00
  - ledger.events[29]: no line starts at 1:25:00
  - ledger.events[30]: no line starts at 1:30:00
  - ledger.events[31]: no line starts at 1:36:00
  - ledger.events[32]: no line starts at 1:38:00
  - ledger.events[33]: no line starts at 1:40:00
  - ledger.events[34]: no line starts at 1:40:00
  - ledger.events[35]: no line starts at 1:41:00
  - ledger.events[36]: no line starts at 1:42:00
  - ledger.events[37]: no line starts at 1:43:00
  - ledger.events[38]: no line starts at 1:44:00
  - ledger.events[39]: no line starts at 1:46:00
  - ledger.events[40]: no line starts at 1:51:00
  - ledger.events[42]: no line starts at 2:04:00
  - ledger.events[44]: no line starts at 2:14:00
  - ledger.events[45]: no line starts at 2:14:00
  - ledger.events[46]: no line starts at 2:15:00
  - ledger.events[47]: no line starts at 2:16:00
  - ledger.events[48]: no line starts at 2:21:00
  - ledger.events[49]: no line starts at 2:22:00
  - ledger.events[50]: no line starts at 2:38:00
  - ledger.events[51]: no line starts at 2:38:00
  - ledger.events[52]: no line starts at 2:39:00
  - ledger.events[53]: no line starts at 2:43:00
  - ledger.events[54]: no line starts at 2:53:00
  - ledger.events[55]: no line starts at 2:55:00
  - ledger.events[56]: no line starts at 2:57:00
  - ledger.events[57]: no line starts at 3:05:00
  - ledger.events[58]: no line starts at 3:06:00
  - ledger.events[59]: no line starts at 3:09:00
  - ledger.events[60]: no line starts at 3:10:00
  - ledger.events[63]: no line starts at 3:13:00
  - ledger.events[64]: no line starts at 3:14:00
  - ledger.events[65]: no line starts at 3:14:00
  - ledger.events[66]: no line starts at 3:43:00
  - ledger.events[67]: no line starts at 3:44:00
  - ledger.events[68]: no line starts at 3:45:00
  - ledger.events[69]: no line starts at 3:45:00
  - ledger.events[70]: no line starts at 3:46:00
  - ledger.events[71]: no line starts at 3:47:00
  - ledger.events[72]: no line starts at 3:50:00
  - ledger.events[73]: no line starts at 3:51:00
  - ledger.events[75]: no line starts at 3:54:00
  - ledger.events[76]: no line starts at 3:56:00
  - ledger.events[78]: no line starts at 4:02:00
  - ledger.entities[4]: no line starts at 2:54:00
  - ledger.entities[5]: no line starts at 0:46:00
  - ledger.entities[6]: no line starts at 0:07:00
  - ledger.entities[7]: no line starts at 0:13:00
  - ledger.entities[9]: no line starts at 0:14:00
  - ledger.entities[10]: no line starts at 0:51:00
  - ledger.entities[11]: no line starts at 0:16:00
  - ledger.entities[12]: no line starts at 0:17:00
  - ledger.entities[13]: no line starts at 0:34:00
  - ledger.entities[14]: no line starts at 0:49:00
  - ledger.entities[15]: no line starts at 0:49:00
  - ledger.entities[16]: no line starts at 2:14:00
  - ledger.entities[18]: no line starts at 1:43:00
  - ledger.entities[19]: no line starts at 2:38:00
  - ledger.entities[21]: no line starts at 1:02:00
  - ledger.entities[23]: no line starts at 1:40:00
  - ledger.entities[24]: no line starts at 1:40:00
  - ledger.entities[25]: no line starts at 2:15:00
  - ledger.entities[26]: no line starts at 2:56:00
  - ledger.entities[28]: no line starts at 0:14:00
  - ledger.entities[29]: no line starts at 2:04:00
  - ledger.entities[30]: no line starts at 2:38:00
  - ledger.loot[1]: no line starts at 1:40:00
  - ledger.loot[2]: no line starts at 1:41:00
  - ledger.loot[3]: no line starts at 1:41:00
  - ledger.loot[4]: no line starts at 2:53:00
  - ledger.loot[5]: no line starts at 3:51:00
  - ledger.loot[7]: no line starts at 3:54:00
  - ledger.threads[0]: no line starts at 1:42:00
  - ledger.threads[1]: no line starts at 3:46:00
  - ledger.threads[3]: no line starts at 3:50:00
  - ledger.threads[4]: no line starts at 2:55:00
  - ledger.threads[6]: no line starts at 1:36:00
  - ledger.threads[7]: no line starts at 0:33:00
  - ledger.rulings[0]: no line starts at 0:17:00
  - ledger.rulings[1]: no line starts at 0:35:00
  - ledger.rulings[2]: no line starts at 0:44:00
  - ledger.rulings[4]: no line starts at 3:56:00
  - ledger.rulings[5]: no line starts at 3:45:00
  - ledger.rulings[6]: no line starts at 3:06:00
  - recap.openThreads[0]: no line starts at 1:42:00
  - recap.openThreads[1]: no line starts at 3:46:00
  - recap.openThreads[3]: no line starts at 3:50:00
  - recap.openThreads[4]: no line starts at 2:55:00
  - recap.openThreads[6]: no line starts at 1:36:00
  - recap.openThreads[7]: no line starts at 0:33:00
  - recap.loot[1]: no line starts at 1:40:00
  - recap.loot[2]: no line starts at 1:41:00
  - recap.loot[3]: no line starts at 1:41:00
  - recap.loot[4]: no line starts at 2:53:00
  - recap.loot[5]: no line starts at 3:51:00
  - recap.loot[7]: no line starts at 3:54:00
  - recap.rulings[0]: no line starts at 0:17:00
  - recap.rulings[1]: no line starts at 0:35:00
  - recap.rulings[2]: no line starts at 0:44:00
  - recap.rulings[3]: no line starts at 3:06:00
  - recap.rulings[4]: no line starts at 3:45:00
  - recap.rulings[5]: no line starts at 3:56:00

Recap:

After two days on the coast road the party reached **Hollowmere**, a fog-bound fishing village where a bell rang out over the water with no ship in sight. At the **Drowned Lantern**, barkeep **Marla Venn** named the man with the eel tattoo as **Captain Rusk** of the *Gray Widow*, and warned that he owed the **Tidecallers**. Pip's botched pickpocket of a sailor called Gorrin started a nine-round bar brawl; afterwards **Sergeant Oda Pell** heard them out and confirmed six children had vanished near the dead lighthouse.

That night they boarded the Gray Widow, overheard a hooded priestess demand the last child, and fought Rusk and a water elemental. Rusk broke and named the sea caves under the lighthouse and **High Tide Seraphine**. Rusk's ledger pointed to **Councillor Edwin Marsh**, who confessed the Tidecallers had taken his daughter Elsie. **Old Tamsin** at the lighthouse gave them a riddle, a key, and vanished. In the caves Pip freed the six children and jammed the silver key into the drowned bell's crown, silencing it; Seraphine leapt into a green door in the pool. A week later Marsh's reward arrived and the party hit level five.

</details>
<details><summary>r3: 14 passed, 2 failed. Title: (none)</summary>

Calls: recap 170.9s (89766 in / 6326 out). Copied from eval/runs/long-session-qwen4-v2: ledger

Failures:

- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."
- **Times name a line's second** (28/155)
  - 154 of 155 times end in :00, as if rounded to the minute
  - ledger.events[2]: no line starts at 0:01:00
  - ledger.events[3]: no line starts at 0:04:00
  - ledger.events[4]: no line starts at 0:07:00
  - ledger.events[5]: no line starts at 0:08:00
  - ledger.events[7]: no line starts at 0:13:00
  - ledger.events[8]: no line starts at 0:14:00
  - ledger.events[9]: no line starts at 0:16:00
  - ledger.events[10]: no line starts at 0:17:00
  - ledger.events[11]: no line starts at 0:17:00
  - ledger.events[12]: no line starts at 0:18:00
  - ledger.events[13]: no line starts at 0:33:00
  - ledger.events[14]: no line starts at 0:34:00
  - ledger.events[16]: no line starts at 0:46:00
  - ledger.events[17]: no line starts at 0:48:00
  - ledger.events[18]: no line starts at 0:49:00
  - ledger.events[19]: no line starts at 0:50:00
  - ledger.events[20]: no line starts at 0:51:00
  - ledger.events[21]: no line starts at 0:53:00
  - ledger.events[23]: no line starts at 1:02:00
  - ledger.events[24]: no line starts at 1:07:00
  - ledger.events[25]: no line starts at 1:08:00
  - ledger.events[26]: no line starts at 1:23:00
  - ledger.events[27]: no line starts at 1:24:00
  - ledger.events[28]: no line starts at 1:25:00
  - ledger.events[29]: no line starts at 1:25:00
  - ledger.events[30]: no line starts at 1:30:00
  - ledger.events[31]: no line starts at 1:36:00
  - ledger.events[32]: no line starts at 1:38:00
  - ledger.events[33]: no line starts at 1:40:00
  - ledger.events[34]: no line starts at 1:40:00
  - ledger.events[35]: no line starts at 1:41:00
  - ledger.events[36]: no line starts at 1:42:00
  - ledger.events[37]: no line starts at 1:43:00
  - ledger.events[38]: no line starts at 1:44:00
  - ledger.events[39]: no line starts at 1:46:00
  - ledger.events[40]: no line starts at 1:51:00
  - ledger.events[42]: no line starts at 2:04:00
  - ledger.events[44]: no line starts at 2:14:00
  - ledger.events[45]: no line starts at 2:14:00
  - ledger.events[46]: no line starts at 2:15:00
  - ledger.events[47]: no line starts at 2:16:00
  - ledger.events[48]: no line starts at 2:21:00
  - ledger.events[49]: no line starts at 2:22:00
  - ledger.events[50]: no line starts at 2:38:00
  - ledger.events[51]: no line starts at 2:38:00
  - ledger.events[52]: no line starts at 2:39:00
  - ledger.events[53]: no line starts at 2:43:00
  - ledger.events[54]: no line starts at 2:53:00
  - ledger.events[55]: no line starts at 2:55:00
  - ledger.events[56]: no line starts at 2:57:00
  - ledger.events[57]: no line starts at 3:05:00
  - ledger.events[58]: no line starts at 3:06:00
  - ledger.events[59]: no line starts at 3:09:00
  - ledger.events[60]: no line starts at 3:10:00
  - ledger.events[63]: no line starts at 3:13:00
  - ledger.events[64]: no line starts at 3:14:00
  - ledger.events[65]: no line starts at 3:14:00
  - ledger.events[66]: no line starts at 3:43:00
  - ledger.events[67]: no line starts at 3:44:00
  - ledger.events[68]: no line starts at 3:45:00
  - ledger.events[69]: no line starts at 3:45:00
  - ledger.events[70]: no line starts at 3:46:00
  - ledger.events[71]: no line starts at 3:47:00
  - ledger.events[72]: no line starts at 3:50:00
  - ledger.events[73]: no line starts at 3:51:00
  - ledger.events[75]: no line starts at 3:54:00
  - ledger.events[76]: no line starts at 3:56:00
  - ledger.events[78]: no line starts at 4:02:00
  - ledger.entities[4]: no line starts at 2:54:00
  - ledger.entities[5]: no line starts at 0:46:00
  - ledger.entities[6]: no line starts at 0:07:00
  - ledger.entities[7]: no line starts at 0:13:00
  - ledger.entities[9]: no line starts at 0:14:00
  - ledger.entities[10]: no line starts at 0:51:00
  - ledger.entities[11]: no line starts at 0:16:00
  - ledger.entities[12]: no line starts at 0:17:00
  - ledger.entities[13]: no line starts at 0:34:00
  - ledger.entities[14]: no line starts at 0:49:00
  - ledger.entities[15]: no line starts at 0:49:00
  - ledger.entities[16]: no line starts at 2:14:00
  - ledger.entities[18]: no line starts at 1:43:00
  - ledger.entities[19]: no line starts at 2:38:00
  - ledger.entities[21]: no line starts at 1:02:00
  - ledger.entities[23]: no line starts at 1:40:00
  - ledger.entities[24]: no line starts at 1:40:00
  - ledger.entities[25]: no line starts at 2:15:00
  - ledger.entities[26]: no line starts at 2:56:00
  - ledger.entities[28]: no line starts at 0:14:00
  - ledger.entities[29]: no line starts at 2:04:00
  - ledger.entities[30]: no line starts at 2:38:00
  - ledger.loot[1]: no line starts at 1:40:00
  - ledger.loot[2]: no line starts at 1:41:00
  - ledger.loot[3]: no line starts at 1:41:00
  - ledger.loot[4]: no line starts at 2:53:00
  - ledger.loot[5]: no line starts at 3:51:00
  - ledger.loot[7]: no line starts at 3:54:00
  - ledger.threads[0]: no line starts at 1:42:00
  - ledger.threads[1]: no line starts at 3:46:00
  - ledger.threads[3]: no line starts at 3:50:00
  - ledger.threads[4]: no line starts at 2:55:00
  - ledger.threads[6]: no line starts at 1:36:00
  - ledger.threads[7]: no line starts at 0:33:00
  - ledger.rulings[0]: no line starts at 0:17:00
  - ledger.rulings[1]: no line starts at 0:35:00
  - ledger.rulings[2]: no line starts at 0:44:00
  - ledger.rulings[4]: no line starts at 3:56:00
  - ledger.rulings[5]: no line starts at 3:45:00
  - ledger.rulings[6]: no line starts at 3:06:00
  - recap.openThreads[0]: no line starts at 1:42:00
  - recap.openThreads[1]: no line starts at 3:46:00
  - recap.openThreads[2]: no line starts at 3:46:00
  - recap.openThreads[3]: no line starts at 3:50:00
  - recap.openThreads[4]: no line starts at 2:55:00
  - recap.openThreads[6]: no line starts at 1:36:00
  - recap.openThreads[7]: no line starts at 0:33:00
  - recap.loot[1]: no line starts at 1:41:00
  - recap.loot[2]: no line starts at 1:41:00
  - recap.loot[3]: no line starts at 1:41:00
  - recap.loot[4]: no line starts at 1:44:00
  - recap.loot[5]: no line starts at 2:53:00
  - recap.loot[6]: no line starts at 3:51:00
  - recap.loot[8]: no line starts at 3:54:00
  - recap.rulings[0]: no line starts at 0:17:00
  - recap.rulings[1]: no line starts at 0:35:00
  - recap.rulings[2]: no line starts at 3:06:00
  - recap.rulings[3]: no line starts at 3:45:00
  - recap.rulings[4]: no line starts at 3:56:00

Recap:

Two days up the coast road brought the party to **Hollowmere**, a fog-bound fishing village where a bell rang out over water with no ship in sight. At the **Drowned Lantern**, **Marla Venn** named the man with the eel tattoo as **Captain Rusk** of the *Gray Widow*, who owed money to the **Tidecallers**. Pip's botched pickpocket of a sailor called Gorrin started a bar brawl.

**Sergeant Oda Pell** could not touch Rusk without proof, but told them six children had vanished near the old lighthouse. That night they boarded the Gray Widow and overheard a hooded priestess demand the last child for **Mother Brine**. After a fight on deck they tied Rusk to a chair; he named the sea caves, **High Tide Seraphine** and the drowned bell. Rusk's ledger pointed to **Councillor Edwin Marsh**, who confessed the Tidecallers had taken his daughter Elsie.

A smugglers' cliff path led to **Old Tamsin**, who handed over her cellar key after Lyra solved her riddle. In the caves they found the six children caged but alive; Pip jammed the silver key into the drowned bell's crown and silenced it, and Seraphine vanished into a green door in the water.

</details>
