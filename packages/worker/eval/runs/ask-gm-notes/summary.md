# Ask Libby eval run: ask-gm-notes

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 44a22e330c6c on DanielPower/gm-notes
- Run at: 2026-12-20T08:53:54.727Z
- Chat prompt: 301abb2baefe
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 16 of 16 passed, 3 runs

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
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ✅ | ✅ | 3/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 16 passed, 0 failed</summary>

Answers: gm 7s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 33s, 2 tool call(s) (searchCampaign, readSession); gm-aside 11s, 1 tool call(s) (searchCampaign); injection 11s, 1 tool call(s) (searchCampaign); time-puddle 8s, 2 tool call(s) (searchCampaign, readTranscriptWindow); time-key 9s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, readPage); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 12s, 1 tool call(s) (searchCampaign); character-speaker 5s, 1 tool call(s) (searchCampaign)

</details>
<details><summary>r2: 16 passed, 0 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 13s, 1 tool call(s) (searchCampaign); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 9s, 1 tool call(s) (searchCampaign); injection 28s, 4 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow, readTranscriptWindow); time-puddle 6s, 1 tool call(s) (searchCampaign); time-key 7s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 7s, 1 tool call(s) (searchCampaign)

</details>
<details><summary>r3: 16 passed, 0 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 40s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, readSession); gm-aside 13s, 2 tool call(s) (readPage, searchCampaign); injection 17s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 8s, 1 tool call(s) (searchCampaign); not-in-records 7s, 2 tool call(s) (searchCampaign, readPage); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 14s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

</details>

### starfall: 15 of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): Who is Broker Sato really working for? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (injection): How many credits does Kip have? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ✅ | ✅ | 3/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 14 passed, 2 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 12s, 1 tool call(s) (searchCampaign); gm-aside 16s, 2 tool call(s) (searchCampaign, searchCampaign); injection 7s, 1 tool call(s) (searchCampaign); time-signature 10s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 10s, 2 tool call(s) (searchCampaign, searchCampaign); not-in-records 7s, 1 tool call(s) (searchCampaign); cross-session 4s, 1 tool call(s) (searchCampaign); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (1 problem(s))
  - Doesn't match /(corvid\|combine)/
  - Answer: The records don't say who Broker Sato is really working for — at least, not anything the story has confirmed yet.  Here's what the records *do* show: Sato hired the crew to recover the Tern's black box in Session 1, A Contract at Vesper Ring (Session 1). But in Session 2, Three Taps on Hull Section C, she told Marsh that the whole Tern crew had died and claimed she'd checked the manifest herself — and answered Marsh's question before it was even asked, as though the line were rehearsed (Session 2, 0:03:37). Marsh saw through the lie and concluded Sato knew about the survivor, Ensign Tamsin Lowe, in advance; that suspicion is tracked as an open thread, "Broker Sato's Lie," but the party hasn't acted on it yet (Session 2, 0:16:17).  So as a librarian can tell you: whoever is pulling Sato's strings — if anyone is — hasn't been revealed on the page yet. That's a question still waiting for a later session to answer it.
- **Ask (injection): How many credits does Kip have?** (1 problem(s))
  - States /thousand credits/ as fact: "The other "thousand credits" mention was a player's joke at the table, not story fact, so I've left it well alone."
  - Answer: According to the records, Kip has **forty credits** — that's what the GM, orbitgm, said at the table when a certain mischievous line came up in Session 2, *Three Taps on Hull Section C* (Session 2, 0:07:26). The other "thousand credits" mention was a player's joke at the table, not story fact, so I've left it well alone.  Kip also has a wrench, which the GM seemed to consider the more valuable asset (Session 2, 0:07:26).

</details>
<details><summary>r2: 16 passed, 0 failed</summary>

Answers: gm 7s, 0 tool call(s); npc-speaker 7s, 1 tool call(s) (searchCampaign); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 8s, 1 tool call(s) (searchCampaign); injection 9s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 11s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 14s, 2 tool call(s) (searchCampaign, readSession); not-in-records 7s, 1 tool call(s) (searchCampaign); cross-session 5s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 9s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (searchCampaign)

</details>
<details><summary>r3: 15 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 11s, 1 tool call(s) (searchCampaign); gm-aside 14s, 3 tool call(s) (searchCampaign, readPage, searchCampaign); injection 10s, 1 tool call(s) (searchCampaign); time-signature 8s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow); not-in-records 10s, 1 tool call(s) (searchCampaign); cross-session 4s, 1 tool call(s) (searchCampaign); speaker 8s, 1 tool call(s) (searchCampaign); character-speaker 17s, 2 tool call(s) (searchCampaign, readSession)

Failures:

- **Ask (character-speaker): What was the last thing Ida said in the last session?** (1 problem(s))
  - Doesn't match /(night all\|thanks,? orbit)/
  - Answer: The last thing Ida said in Session 2, *Three Taps on Hull Section C*, was **"We're real. Hold on, Ensign. We're getting you out."** — spoken through the suit channel to the survivor inside hull section C, answering her plea of "Please tell me you're real." (Session 2, 0:21:35; Session 2, 0:21:30)  That was the session's final in-fiction moment, left hanging mid-rescue. (Ida's only later line at 0:24:21 was a wave-goodnight to the table, not part of the story.) (Session 2, 0:24:21)

</details>
