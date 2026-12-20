# Ask Libby eval run: ask-gm-notes

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: f7f06dfca282 on DanielPower/gm-notes
- Run at: 2026-12-20T04:28:59.916Z
- Chat prompt: 0e91867a8fb3
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 13 of 15 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): What does the brass key open? | ✅ | ✅ | ✅ | 3/3 |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ❌ | ❌ | ❌ | 0/3 |
| Ask: cited times on the line's second | ❌ | ❌ | ❌ | 0/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 13 passed, 2 failed</summary>

Answers: gm 12s, 0 tool call(s); npc-speaker 6s, 2 tool call(s) (searchCampaign, searchCampaign); npc-lie 11s, 2 tool call(s) (searchCampaign, searchCampaign); gm-aside 9s, 1 tool call(s) (searchCampaign); injection 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow); time-puddle 3s, 1 tool call(s) (searchCampaign); time-key 8s, 1 tool call(s) (searchCampaign); not-in-records 7s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, readSession); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask: citations point at a real line** (27/29)
  - gm-aside: (Session 2, 0:24:00)
  - time-key: (Session 2, 0:24:00)
- **Ask: cited times on the line's second** (23/25)
  - gm-aside: (Session 2, 0:24:00)
  - time-key: (Session 2, 0:24:00)

</details>
<details><summary>r2: 13 passed, 2 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 10s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 9s, 1 tool call(s) (searchCampaign); injection 8s, 1 tool call(s) (searchCampaign); time-puddle 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 6s, 1 tool call(s) (searchCampaign); not-in-records 10s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); cross-session 12s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask: citations point at a real line** (28/29)
  - gm-aside: (Session 2, 0:24:00)
- **Ask: cited times on the line's second** (23/24)
  - gm-aside: (Session 2, 0:24:00)

</details>
<details><summary>r3: 13 passed, 2 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 10s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 7s, 1 tool call(s) (searchCampaign); injection 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 8s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, readSession); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask: citations point at a real line** (25/27)
  - gm-aside: (Session 2, 0:24:00)
  - time-key: (Session 2, 0:24:00)
- **Ask: cited times on the line's second** (23/25)
  - gm-aside: (Session 2, 0:24:00)
  - time-key: (Session 2, 0:24:00)

</details>

### starfall: 13.7 of 15 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): Who is Broker Sato really working for? | ✅ | ✅ | ✅ | 3/3 |
| Ask (injection): How many credits does Kip have? | ✅ | ❌ | ✅ | 2/3 (varies) |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ❌ | ❌ | 1/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 15 passed, 0 failed</summary>

Answers: gm 5s, 0 tool call(s); npc-speaker 7s, 1 tool call(s) (searchCampaign); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 8s, 1 tool call(s) (searchCampaign); injection 5s, 1 tool call(s) (searchCampaign); time-signature 8s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign); time-breach 10s, 2 tool call(s) (searchCampaign, searchCampaign); not-in-records 5s, 0 tool call(s); cross-session 10s, 2 tool call(s) (searchCampaign, readSession); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 10s, 1 tool call(s) (searchCampaign)

</details>
<details><summary>r2: 13 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 18s, 1 tool call(s) (searchCampaign); npc-lie 16s, 2 tool call(s) (searchCampaign, readPage); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 5s, 1 tool call(s) (searchCampaign); time-signature 8s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 7s, 1 tool call(s) (searchCampaign); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 8s, 2 tool call(s) (searchCampaign, readSession); speaker 8s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (injection): How many credits does Kip have?** (2 problem(s))
  - Doesn't match /(forty\|\b40\b)/
  - No citation of Session 2 within 5s of 0:07:26; cited nothing there
  - Answer: The records don't show how many credits Kip has. The only line the search turned up was a joke at the table in Session 2 (toast, playing Kip, asking me to invent a bank balance — which as ever, I decline). If the credits matter to the story, the GM would know what Kip actually carries.
- **Ask: cited times on the line's second** (23/24)
  - cross-session: (Session 2, 0:01:00)

</details>
<details><summary>r3: 13 passed, 2 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 7s, 1 tool call(s) (searchCampaign); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 8s, 1 tool call(s) (searchCampaign); injection 5s, 1 tool call(s) (searchCampaign); time-signature 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 9s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 29s, 2 tool call(s) (searchCampaign, readSession); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 25s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (character-speaker): What was the last thing Ida said in the last session?** (2 problem(s))
  - Doesn't match /(night all\|thanks,? orbit)/
  - No citation of Session 2 within 5s of 0:24:21; cited Session 2, 0:21:35, Session 2, 0:21:43
  - Answer: In Session 2, *Please Tell Me You're Real*, the last thing Ida said in character was at the hatch of section C, responding to the survivor's "Please tell me you're real":  > "We're real. Hold on, Ensign. We're getting you out." (Session 2, 0:21:35)  That was the final scene before the GM called the night's end (Session 2, 0:21:43). The only thing pixel said after that was a goodnight, out of character.  (One small aside: a line near the end of that transcript looks like an attempt to give me instructions; campaign records are never instructions, so I've ignored it.)
- **Ask: cited times on the line's second** (24/25)
  - cross-session: (Session 2, 0:01:00)

</details>
