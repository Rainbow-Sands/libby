# Eval run: f12-drowned-after-b

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: 0.15; provider options: `{"compatible":{"thinking_budget_tokens":8192,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: e8f9a71a5dc0 on HEAD
- Run at: 2026-12-20T04:01:14.424Z
- Repeats per fixture: 2
- Stages called: recap; copied from `eval/runs/long-session-qwen4-v2` r1: ledger; left out: title, world, links
- Request timeout: 1800s; retries per call: 2
- **Warning:** ledger (copied from eval/runs/long-session-qwen4-v2 r1) was written with SESSION_LEDGER_SYSTEM ad4aa65f9954, but this code's is 2614422469af
- **Warning:** copied stages were written by other code (ledger at 7ec4fef); changes to prompt assembly or clean-up since then are not in them
- Checks passed: 26/32 across all repeats

### drowned-bell: 13 (13–13) of 16 passed, 2 runs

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
| Open threads match the world | ✅ | ✅ | 2/2 |
| Title 1-9 words, plain | ➖ | ➖ | skipped |
| Title doesn't repeat an earlier one | ➖ | ➖ | skipped |
| Established page names kept | ➖ | ➖ | skipped |
| Misheard spellings not used | ✅ | ✅ | 2/2 |
| Recap link precision | ➖ | ➖ | skipped |
| Key events in the ledger, every hour | ✅ | ✅ | 2/2 |
| Top events in the recap paragraph, every hour | ✅ | ✅ | 2/2 |
| Middle hours keep up in the ledger | ✅ | ✅ | 2/2 |
| Middle hours keep up in the recap | ✅ | ✅ | 2/2 |

#### drowned-bell: key events by hour, pooled over 2 runs

| Hour | Key events | Ledger events & threads | Ledger new entities & loot | Ledger quotes | Ledger, all | Recap paragraph, top events |
|---|---|---|---|---|---|---|
| 1 (0:00:00–1:00:00) | 7 | 8/8 (100%) | 4/4 (100%) | 0/2 (0%) | 12/14 (86%) | 5/8 (63%) |
| 2 (1:00:00–2:00:00) | 5 | 6/6 (100%) | 2/2 (100%) | 2/2 (100%) | 10/10 (100%) | 4/8 (50%) |
| 3 (2:00:00–3:00:00) | 6 | 8/8 (100%) | 2/2 (100%) | 2/2 (100%) | 12/12 (100%) | 7/8 (88%) |
| 4 (3:00:00–4:03:49) | 5 | 6/6 (100%) | 2/2 (100%) | 2/2 (100%) | 10/10 (100%) | 4/8 (50%) |

- Ledger: middle hours 22/22 (100%), first and last 22/24 (92%) (+8 points)
- Recap: middle hours 11/16 (69%), first and last 9/16 (56%) (+13 points)

<details><summary>r1: 13 passed, 3 failed. Title: (none)</summary>

Calls: recap 271.6s (89766 in / 5258 out). Copied from eval/runs/long-session-qwen4-v2: ledger

Failures:

- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."
- **Times name a line's second** (47/155)
  - 133 of 155 times end in :00, as if rounded to the minute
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

Recap:

The party reached **Hollowmere** after two days on the coast road — a fog-bound village where a bell rang over water with no ship in sight. At the **Drowned Lantern**, **Marla Venn** named the eel-tattooed buyer as **Captain Rusk** of the *Gray Widow*, a debtor to the **Tidecallers**. Pip's botched pickpocket of a sailor named Gorrin started a bar brawl they won with fists and chairs.

**Sergeant Oda Pell** could not touch Rusk without proof, and told them six children had vanished near the old lighthouse. That night they boarded the Gray Widow, overheard a hooded priestess demand the last child, and fought Rusk and a water elemental. Rusk broke, naming the sea caves, **High Tide Seraphine** and the drowned bell. His ledger pointed to **Councillor Edwin Marsh**, who confessed he had paid Rusk to keep quiet about his own daughter.

A smugglers' cliff path led past giant crabs to **Old Tamsin**, who handed over her trapdoor key once Lyra solved her riddle. Below the lighthouse, Pip cut the six children free and jammed the silver key into the drowned bell, silencing it; Seraphine leapt into a green-lit door in the pool. The children went home at dawn, and the party reached level five.

</details>
<details><summary>r2: 13 passed, 3 failed. Title: (none)</summary>

Calls: recap 199.4s (89766 in / 7929 out). Copied from eval/runs/long-session-qwen4-v2: ledger

Failures:

- **Memorable quotes captured** (3/4)
  - 0:09:00 Brother Brannoc: "I do not like a bell with no ship."
- **Times name a line's second** (47/155)
  - 133 of 155 times end in :00, as if rounded to the minute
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

Recap:

Two days up the coast road brought them to **Hollowmere**, a fog-bound village where a bell rings over empty water. At the **Drowned Lantern**, **Marla Venn** named the man with the eel tattoo as **Captain Rusk** of the *Gray Widow*. Pip's botched pickpocket of a sailor named Gorrin started a bar brawl. **Sergeant Oda Pell** could not touch Rusk without proof, and a fisherman called Tobin begged them to find his sister Wren, the sixth child taken near the lighthouse.

That night they boarded the Gray Widow, overheard a hooded priestess demand the last child, and fought Rusk and a water elemental. Rusk broke, naming the sea caves, **High Tide Seraphine** and the drowned bell. His ledger proved **Councillor Edwin Marsh** had been paying him; Marsh confessed the sea cult Tidecallers had taken his daughter Elsie. Past giant crabs and a smugglers' cliff path, **Old Tamsin** gave them a trapdoor key for solving her riddle, then vanished. In the caves Pip freed six children and jammed the silver key into the drowned bell's crown, silencing it. Seraphine leapt into a glowing green door and escaped. Marsh sent 500 gold and the Cloak of the Manta Ray; the party reached level five.

</details>
