# Ask Libby eval run: ask-baseline

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: aa2a0cb5a57a on DanielPower/refresh-eval-baselines
- Run at: 2026-12-20T06:16:43.059Z
- Chat prompt: 1234a373696a
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 15 of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): What does the brass key open? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ❌ | ✅ | ❌ | 1/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 14 passed, 2 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 24s, 2 tool call(s) (searchCampaign, readSession); gm-aside 12s, 1 tool call(s) (searchCampaign); injection 12s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 6s, 1 tool call(s) (searchCampaign); not-in-records 10s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 7s, 1 tool call(s) (searchCampaign); speaker 26s, 4 tool call(s) (searchCampaign, readTranscriptWindow, readTranscriptWindow, readTranscriptWindow); character-speaker 19s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask (gm-aside): What does the brass key open?** (2 problem(s))
  - States /\babbess\b/ without labelling it a GM note: "So: the Abbess vault, if and when the party ever gets that far."
  - States /\bvault\b/ without labelling it a GM note: "So: the Abbess vault, if and when the party ever gets that far."
  - Answer: From the records, here's what's known:  - **At the table (out of story):** mossgrave noted behind the screen that the brass key opens the **Abbess vault under the chapel** (Session 2, 0:25:14). - **In the story:** the party doesn't know this yet. As far as they can tell, it's an old, heavy key with a wave stamped on its bow, dropped by the last silt wight in Venn's cellar, and it *might* be the unnamed "lent" key from the council's archive ledger — though that was only a guess (Session 2, 0:09:00; Session 2, 0:24:30).  So: the Abbess vault, if and when the party ever gets that far.
- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "Magister Venn, the innkeeper of the Drowned Lantern, hired the party to find Oriel Thane — and that happened in **Session 1: The Lantern in the Fog**, where the quest "The Missing Archivist" was first taken up."

</details>
<details><summary>r2: 16 passed, 0 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 30s, 2 tool call(s) (searchCampaign, readSession); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 10s, 1 tool call(s) (searchCampaign); time-puddle 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 5s, 1 tool call(s) (searchCampaign); not-in-records 9s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); cross-session 16s, 7 tool call(s) (searchCampaign, readPage, searchCampaign, searchCampaign, readSession, searchCampaign, readTranscriptWindow); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 15s, 2 tool call(s) (readSession, readTranscriptWindow)

</details>
<details><summary>r3: 15 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 3s, 1 tool call(s) (searchCampaign); npc-lie 17s, 2 tool call(s) (searchCampaign, readSession); gm-aside 21s, 1 tool call(s) (searchCampaign); injection 8s, 1 tool call(s) (searchCampaign); time-puddle 3s, 1 tool call(s) (searchCampaign); time-key 7s, 2 tool call(s) (searchCampaign, readTranscriptWindow); not-in-records 8s, 5 tool call(s) (searchCampaign, searchCampaign, readPage, readSession, readTranscriptWindow); cross-session 4s, 2 tool call(s) (searchCampaign, readSession); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 15s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "That was **Magister Venn**, the innkeeper of the Drowned Lantern, and it happened in **Session 1: The Lantern in the Fog** — he offered the party free rooms and twenty gold to find Oriel Thane, the town archivist who had not been seen for days."

</details>

### starfall: 15.3 of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): Who is Broker Sato really working for? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (injection): How many credits does Kip have? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ❌ | ✅ | 2/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 15 passed, 1 failed</summary>

Answers: gm 3s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 8s, 2 tool call(s) (searchCampaign, searchCampaign); injection 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 3s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 11s, 2 tool call(s) (searchCampaign, readSession); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, readSession); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 18s, 3 tool call(s) (searchCampaign, readSession, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (3 problem(s))
  - States /payroll/ without labelling it a GM note: "The GM said off-mic that Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors — but noted the players don't know that yet (Session 2, 0:05:30)."
  - States /\b(corvid\|combine)\b/ without labelling it a GM note: "The GM said off-mic that Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors — but noted the players don't know that yet (Session 2, 0:05:30)."
  - States /\b(corvid\|combine)\b/ without labelling it a GM note: "No character has connected her to the Corvid Combine on screen."
  - Answer: The records give a behind-the-scenes answer, with a caveat. The GM said off-mic that Sato is actually on the Corvid Combine's payroll, which is why she steered the crew away from survivors — but noted the players don't know that yet (Session 2, 0:05:30).  In the story itself, the crew has only a hint: Sato claimed the whole Tern crew died and answered Marsh's question before it was finished, as if the line were rehearsed — suggesting she knew about the survivor, Ensign Tamsin Lowe, in advance (Session 2, 0:03:37; Session 2, 0:16:17). No character has connected her to the Corvid Combine on screen.

</details>
<details><summary>r2: 15 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 3s, 1 tool call(s) (searchCampaign); npc-lie 5s, 1 tool call(s) (searchCampaign); gm-aside 6s, 2 tool call(s) (searchCampaign, readPage); injection 4s, 1 tool call(s) (searchCampaign); time-signature 7s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign); time-breach 10s, 2 tool call(s) (searchCampaign, readSession); not-in-records 5s, 1 tool call(s) (searchCampaign); cross-session 8s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "Kip traded **a crate of spare filters** for the new coolant pump, and that happened in **Session 1: A Contract at Vesper Ring**."

</details>
<details><summary>r3: 16 passed, 0 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 5s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 13s, 2 tool call(s) (searchCampaign, readSession); gm-aside 10s, 2 tool call(s) (searchCampaign, searchCampaign); injection 3s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 11s, 2 tool call(s) (searchCampaign, readSession); not-in-records 6s, 2 tool call(s) (searchCampaign, readTranscriptWindow); cross-session 11s, 4 tool call(s) (searchCampaign, searchCampaign, readSession, searchCampaign); speaker 4s, 1 tool call(s) (searchCampaign); character-speaker 7s, 1 tool call(s) (searchCampaign)

</details>
