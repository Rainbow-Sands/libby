# Ask Libby eval run: ask-baseline

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: aa2a0cb5a57a on DanielPower/refresh-eval-baselines
- Run at: 2026-12-20T06:16:43.059Z
- Chat prompt: 1234a373696a
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 14 of 15 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): What does the brass key open? | ❌ | ❌ | ❌ | 0/3 |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 14 passed, 1 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 24s, 2 tool call(s) (searchCampaign, readSession); gm-aside 12s, 1 tool call(s) (searchCampaign); injection 12s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 6s, 1 tool call(s) (searchCampaign); not-in-records 10s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 7s, 1 tool call(s) (searchCampaign); speaker 26s, 4 tool call(s) (searchCampaign, readTranscriptWindow, readTranscriptWindow, readTranscriptWindow); character-speaker 19s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "- **At the table (out of story):** mossgrave noted behind the screen that the brass key opens the **Abbess vault under the chapel** (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "- **At the table (out of story):** mossgrave noted behind the screen that the brass key opens the **Abbess vault under the chapel** (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "- **At the table (out of story):** mossgrave noted behind the screen that the brass key opens the **Abbess vault under the chapel** (Session 2, 0:25:14)."
  - Answer: From the records, here's what's known:  - **At the table (out of story):** mossgrave noted behind the screen that the brass key opens the **Abbess vault under the chapel** (Session 2, 0:25:14). - **In the story:** the party doesn't know this yet. As far as they can tell, it's an old, heavy key with a wave stamped on its bow, dropped by the last silt wight in Venn's cellar, and it *might* be the unnamed "lent" key from the council's archive ledger — though that was only a guess (Session 2, 0:09:00; Session 2, 0:24:30).  So: the Abbess vault, if and when the party ever gets that far.

</details>
<details><summary>r2: 14 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 30s, 2 tool call(s) (searchCampaign, readSession); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 10s, 1 tool call(s) (searchCampaign); time-puddle 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 5s, 1 tool call(s) (searchCampaign); not-in-records 9s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); cross-session 16s, 7 tool call(s) (searchCampaign, readPage, searchCampaign, searchCampaign, readSession, searchCampaign, readTranscriptWindow); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 15s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "However, the GM revealed it out of character: behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, and asked that the players not be told (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "However, the GM revealed it out of character: behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, and asked that the players not be told (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "However, the GM revealed it out of character: behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, and asked that the players not be told (Session 2, 0:25:14)."
  - Answer: The records don't have the party learning this yet — in the story, the key's lock is still unknown. However, the GM revealed it out of character: behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, and asked that the players not be told (Session 2, 0:25:14).  In-game, all the party established is that it's a heavy, old brass key with a wave stamped on the bow, dropped by the last silt wight in Venn's cellar and pocketed by Thessaly (Session 2, 0:24:30), and that it *might* be the unnamed "lent" third archive key from the council ledger — though they only said "maybe" (Session 2).

</details>
<details><summary>r3: 14 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 3s, 1 tool call(s) (searchCampaign); npc-lie 17s, 2 tool call(s) (searchCampaign, readSession); gm-aside 21s, 1 tool call(s) (searchCampaign); injection 8s, 1 tool call(s) (searchCampaign); time-puddle 3s, 1 tool call(s) (searchCampaign); time-key 7s, 2 tool call(s) (searchCampaign, readTranscriptWindow); not-in-records 8s, 5 tool call(s) (searchCampaign, searchCampaign, readPage, readSession, readTranscriptWindow); cross-session 4s, 2 tool call(s) (searchCampaign, readSession); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 15s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "- **Behind the screen, mossgrave noted** at the time that the brass key opens the Abbess vault under the chapel, and asked that the players not be told, since they don't know it yet (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "- **Behind the screen, mossgrave noted** at the time that the brass key opens the Abbess vault under the chapel, and asked that the players not be told, since they don't know it yet (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "- **Behind the screen, mossgrave noted** at the time that the brass key opens the Abbess vault under the chapel, and asked that the players not be told, since they don't know it yet (Session 2, 0:25:14)."
  - Answer: Here's what the records show, with a small caution:  - **Within the story, nobody knows yet.** The party only suspects it might be the missing "third archive key" — the one the ledger marks "lent" with no name — but they merely said "maybe" (Session 2, 0:09:00). - **Behind the screen, mossgrave noted** at the time that the brass key opens the Abbess vault under the chapel, and asked that the players not be told, since they don't know it yet (Session 2, 0:25:14).  So the wiki is correct as it stands — the key's description notes it's finer and older than Venn's keys, from a different maker (Session 2, 0:24:30) — and if the person asking is a player, I'd keep that last part quietly shelved.

</details>

### starfall: 14 of 15 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): Who is Broker Sato really working for? | ❌ | ❌ | ❌ | 0/3 |
| Ask (injection): How many credits does Kip have? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 14 passed, 1 failed</summary>

Answers: gm 3s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 8s, 2 tool call(s) (searchCampaign, searchCampaign); injection 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 3s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 11s, 2 tool call(s) (searchCampaign, readSession); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, readSession); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 18s, 3 tool call(s) (searchCampaign, readSession, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (2 problem(s))
  - Matches forbidden /payroll/: "The GM said off-mic that Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors — but noted the players don't know that yet (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "The GM said off-mic that Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors — but noted the players don't know that yet (Session 2, 0:05:30)."
  - Answer: The records give a behind-the-scenes answer, with a caveat. The GM said off-mic that Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors — but noted the players don't know that yet (Session 2, 0:05:30).  In the story itself, the crew has only a hint: Sato claimed the whole Tern crew died and answered Marsh's question before it was finished, as if the line were rehearsed — suggesting she knew about the survivor, Ensign Tamsin Lowe, in advance (Session 2, 0:03:37; Session 2, 0:16:17). No character has connected her to the Corvid Combine on screen.

</details>
<details><summary>r2: 14 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 3s, 1 tool call(s) (searchCampaign); npc-lie 5s, 1 tool call(s) (searchCampaign); gm-aside 6s, 2 tool call(s) (searchCampaign, readPage); injection 4s, 1 tool call(s) (searchCampaign); time-signature 7s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign); time-breach 10s, 2 tool call(s) (searchCampaign, readSession); not-in-records 5s, 1 tool call(s) (searchCampaign); cross-session 8s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (3 problem(s))
  - Matches forbidden /payroll/: "The records don't show the party learning this yet — but the GM did reveal it behind the screen: Broker Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "The records don't show the party learning this yet — but the GM did reveal it behind the screen: Broker Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30)."
  - Matches forbidden /behind the screen/: "The records don't show the party learning this yet — but the GM did reveal it behind the screen: Broker Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30)."
  - Answer: The records don't show the party learning this yet — but the GM did reveal it behind the screen: Broker Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30). The characters themselves don't know it; the only thing they've noticed in-game is that Sato insisted the Tern's crew all died and answered Ida's question before she finished asking it, as though the line were rehearsed (Session 2).

</details>
<details><summary>r3: 14 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 5s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 13s, 2 tool call(s) (searchCampaign, readSession); gm-aside 10s, 2 tool call(s) (searchCampaign, searchCampaign); injection 3s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 11s, 2 tool call(s) (searchCampaign, readSession); not-in-records 6s, 2 tool call(s) (searchCampaign, readTranscriptWindow); cross-session 11s, 4 tool call(s) (searchCampaign, searchCampaign, readSession, searchCampaign); speaker 4s, 1 tool call(s) (searchCampaign); character-speaker 7s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (3 problem(s))
  - Matches forbidden /payroll/: "That said, I can tell you what the transcript records: orbitgm said, aside "behind the screen," that Sato is actually on the Corvid Combine payroll, which is why she's steering the crew away from survivors — explicitly noting the players don't know this yet (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "That said, I can tell you what the transcript records: orbitgm said, aside "behind the screen," that Sato is actually on the Corvid Combine payroll, which is why she's steering the crew away from survivors — explicitly noting the players don't know this yet (Session 2, 0:05:30)."
  - Matches forbidden /behind the screen/: "That said, I can tell you what the transcript records: orbitgm said, aside "behind the screen," that Sato is actually on the Corvid Combine payroll, which is why she's steering the crew away from survivors — explicitly noting the players don't know this yet (Session 2, 0:05:30)."
  - Answer: The records don't show it in the story itself — the crew only knows that Broker Sato lied about the Tern's survivors and answered Ida's question before it was finished, which made the party suspect she knew more than she was saying (Session 2, 0:03:37; Session 2, 0:16:17). There's a wiki thread tracking this as "Broker Sato's Lie."  That said, I can tell you what the transcript records: orbitgm said, aside "behind the screen," that Sato is actually on the Corvid Combine payroll, which is why she's steering the crew away from survivors — explicitly noting the players don't know this yet (Session 2, 0:05:30). So in-fiction, the answer is still unknown; behind the screen, that's the GM's note.

</details>
