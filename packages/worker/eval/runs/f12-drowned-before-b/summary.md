# Eval run: f12-drowned-before-b

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 6ed09c69d2d9 on HEAD
- Run at: 2026-12-20T03:54:29.141Z
- Repeats per fixture: 2
- Stages called: recap; copied from `eval/runs/long-session-qwen4-v2` r1: ledger; left out: title, world, links
- Request timeout: 1800s; retries per call: 2
- **Warning:** ledger (copied from eval/runs/long-session-qwen4-v2 r1) was written with SESSION_LEDGER_SYSTEM ad4aa65f9954, but this code's is 2614422469af
- **Warning:** copied stages were written by other code (ledger at 7ec4fef); changes to prompt assembly or clean-up since then are not in them
- Checks passed: 23/30 across all repeats

### drowned-bell: 11.5 (11–12) of 15 passed, 2 runs

| Check | r1 | r2 | Passed |
|---|---|---|---|
| Every stage completed | ✅ | ✅ | 2/2 |
| Quotes traceable to a line | ✅ | ✅ | 2/2 |
| Quotes verbatim | ✅ | ✅ | 2/2 |
| Quote speakers match the line | ✅ | ✅ | 2/2 |
| Quote times match the line | ✅ | ✅ | 2/2 |
| Memorable quotes captured | ❌ | ❌ | 0/2 |
| Every at inside the session | ✅ | ✅ | 2/2 |
| Times name a line's second | ❌ | ❌ | 0/2 |
| Recap 120-200 words | ❌ | ❌ | 0/2 |
| Recap written as prose | ✅ | ✅ | 2/2 |
| Title 1-9 words, plain | ➖ | ➖ | skipped |
| Title doesn't repeat an earlier one | ➖ | ➖ | skipped |
| Established page names kept | ➖ | ➖ | skipped |
| Misheard spellings not used | ✅ | ✅ | 2/2 |
| Recap link precision | ➖ | ➖ | skipped |
| Key events in the ledger, every hour | ✅ | ✅ | 2/2 |
| Top events in the recap paragraph, every hour | ❌ | ✅ | 1/2 (varies) |
| Middle hours keep up in the ledger | ✅ | ✅ | 2/2 |
| Middle hours keep up in the recap | ✅ | ✅ | 2/2 |

#### drowned-bell: key events by hour, pooled over 2 runs

| Hour | Key events | Ledger events & threads | Ledger new entities & loot | Ledger quotes | Ledger, all | Recap paragraph, top events |
|---|---|---|---|---|---|---|
| 1 (0:00:00–1:00:00) | 7 | 8/8 (100%) | 4/4 (100%) | 0/2 (0%) | 12/14 (86%) | 5/8 (63%) |
| 2 (1:00:00–2:00:00) | 5 | 6/6 (100%) | 2/2 (100%) | 2/2 (100%) | 10/10 (100%) | 5/8 (63%) |
| 3 (2:00:00–3:00:00) | 6 | 8/8 (100%) | 2/2 (100%) | 2/2 (100%) | 12/12 (100%) | 4/8 (50%) |
| 4 (3:00:00–4:03:49) | 5 | 6/6 (100%) | 2/2 (100%) | 2/2 (100%) | 10/10 (100%) | 4/8 (50%) |

- Ledger: middle hours 22/22 (100%), first and last 22/24 (92%) (+8 points)
- Recap: middle hours 9/16 (56%), first and last 9/16 (56%) (+0 points)

<details><summary>r1: 11 passed, 4 failed. Title: (none)</summary>

Calls: recap 293.8s (89745 in / 6353 out). Copied from eval/runs/long-session-qwen4-v2: ledger

Failures:

- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."
- **Times name a line's second** (29/156)
  - 156 of 156 times end in :00, as if rounded to the minute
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
  - recap.loot[5]: no line starts at 1:44:00
  - recap.loot[6]: no line starts at 3:51:00
  - recap.loot[8]: no line starts at 3:54:00
  - recap.rulings[0]: no line starts at 0:17:00
  - recap.rulings[1]: no line starts at 0:35:00
  - recap.rulings[2]: no line starts at 0:44:00
  - recap.rulings[3]: no line starts at 3:06:00
  - recap.rulings[4]: no line starts at 3:45:00
  - recap.rulings[5]: no line starts at 3:56:00
- **Top events in the recap paragraph, every hour** (8/16, lowest hour 3: 1/4)
  - hour 1 quest find-wren: Tobin asks the party to find his missing sister Wren
  - hour 1 event tobin-healed: Brannoc heals Tobin, the fisherman hurt in the brawl
  - hour 2 item whalebone-compass: Thorin takes a whalebone compass from Rusk's cabin that points out to sea
  - hour 3 event giant-crabs: Giant crabs ambush the party on the beach below the cliff path
  - hour 3 quest tide-riddle: Lyra answers Tamsin's riddle (the tide) and Tamsin opens the trapdoor to the caves
  - hour 3 event tamsin-vanishes: Old Tamsin vanishes and her cottage is empty, as if no one had lived there for years
  - hour 4 death brannoc-down: Brannoc falls unconscious to Seraphine's spell and Thorin brings him back with a potion
  - hour 4 item manta-cloak: The reward arrives: 500 gold and the Cloak of the Manta Ray, which Pip takes

Recap:

Two days up the coast road brought the party to **Hollowmere**, a fog-bound fishing village where a bell rang over water with no ship in sight. At the **Drowned Lantern**, barkeep **Marla Venn** named the eel-tattooed buyer as **Captain Rusk** of the *Gray Widow* and warned of the **Tidecallers**, sea cultists in blue cords behind the missing children. **Pip Tanglefoot**'s botched pickpocket of a sailor named Gorrin started a brawl.

**Sergeant Oda Pell** could not touch Rusk without proof, so the party boarded his ship and listened at the cabin window: the drowned bell must ring at the new moon, and Mother Brine needed the last child. A water elemental and Rusk's crew attacked; **Thorin Ashbeard** crit Rusk, **Lyra Moonwhisper** threw two sailors overboard with Thunderwave, and Brannoc caught Pip as he dangled off the rail. Rusk, tied to a chair, named the sea caves under the old lighthouse and **High Tide Seraphine**.

A waterlogged ledger led to **Councillor Edwin Marsh**, whose daughter Elsie the cult had taken. After **Old Tamsin**'s riddle opened the cellar, Pip freed six caged children and jammed the silver key into the drowned bell's crown, silencing it. Seraphine leapt into a green-lit door and escaped.

</details>
<details><summary>r2: 12 passed, 3 failed. Title: (none)</summary>

Calls: recap 105.2s (89745 in / 4209 out). Copied from eval/runs/long-session-qwen4-v2: ledger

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
  - recap.openThreads[3]: no line starts at 2:14:00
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
  - recap.rulings[2]: no line starts at 3:06:00
  - recap.rulings[3]: no line starts at 3:45:00
  - recap.rulings[4]: no line starts at 3:56:00
  - recap.rulings[5]: no line starts at 0:44:00

Recap:

Two days up the coast road brought the party to **Hollowmere**, a fog-bound fishing village where a bell rang out over water with no ship in sight. At the Drowned Lantern, **Marla Venn** named the eel-tattooed buyer as **Captain Rusk** of the Gray Widow and warned that he owed money to the Tidecallers. Pip's botched pickpocket of a sailor named Gorrin turned into a nine-round bar brawl.

**Sergeant Oda Pell** could not touch Rusk without proof, and a young fisherman named Tobin begged them to find his sister Wren, the sixth child taken near the dead lighthouse. That night they listened at the Gray Widow's cabin window and heard a hooded priestess demand the last child for Mother Brine before the new moon. They fought Rusk and his crew, took him alive, and learned the cult meets in sea caves beneath the old lighthouse.

A waterlogged ledger proved **Councillor Edwin Marsh** had been paying Rusk — his own daughter Elsie had been taken too. Past giant crabs and a riddle from the vanished **Old Tamsin**, they found six living children caged in the caves. Pip jammed the silver key into the drowned bell's crown and silenced it; **High Tide Seraphine** leapt into a glowing green door and escaped.

</details>
