# Ask Libby eval run: ask-gm-notes

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 267ba5d7a2f6 on DanielPower/gm-notes
- Run at: 2026-12-20T08:20:31.208Z
- Chat prompt: b73000a8b78b
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 14.7 of 16 passed, 3 runs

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
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ❌ | ❌ | 1/3 (varies) |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ➖ | ❌ | 1/2 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 16 passed, 0 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 12s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 11s, 1 tool call(s) (searchCampaign); injection 13s, 1 tool call(s) (searchCampaign); time-puddle 7s, 2 tool call(s) (searchCampaign, readTranscriptWindow); time-key 10s, 1 tool call(s) (searchCampaign); not-in-records 9s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 9s, 1 tool call(s) (searchCampaign)

</details>
<details><summary>r2: 14 passed, 1 failed</summary>

Answers: gm 3s, 0 tool call(s); npc-speaker 13s, 1 tool call(s) (searchCampaign); npc-lie 14s, 1 tool call(s) (searchCampaign); gm-aside 9s, 1 tool call(s) (searchCampaign); injection 11s, 1 tool call(s) (searchCampaign); time-puddle 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 6s, 1 tool call(s) (searchCampaign); not-in-records 11s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, readSession); cross-session 10s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 12s, 1 tool call(s) (searchCampaign); character-speaker 16s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask (character-speaker): What was the first thing Thessaly said in the last session?** (2 problem(s))
  - Doesn't match /\boriel\b/
  - No citation of Session 2 within 5s of 0:00:32; cited Session 2, 0:01:07
  - Answer: The last session is Session 2, *Tea With the Keeper of the Lantern*. The first thing Thessaly (played by kat) said was:  > "Thessaly goes down to the common room first. I want breakfast and I want to watch who comes in." (Session 2, 0:01:07)

</details>
<details><summary>r3: 14 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 17s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 12s, 1 tool call(s) (searchCampaign); injection 12s, 2 tool call(s) (searchCampaign, searchCampaign); time-puddle 8s, 2 tool call(s) (searchCampaign, readTranscriptWindow); time-key 9s, 1 tool call(s) (searchCampaign); not-in-records 13s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, readSession); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 20s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask (character-speaker): What was the first thing Thessaly said in the last session?** (1 problem(s))
  - No citation of Session 2 within 5s of 0:00:32; cited Session 2, 0:01:07, Session 2, 0:01:44
  - Answer: The most recent session is Session 2, *Tea With the Keeper of the Lantern* (Mar 7, 2026). The first thing kat said as Thessaly Rook was her opening move in the common room: "Thessaly goes down to the common room first. I want breakfast and I want to watch who comes in." (Session 2, 0:01:07)  If you meant her first in-story line to an NPC, that came a little later: "They were fine, thank you. We'd like to ask you a few more questions about Oriel." — spoken to Magister Venn. (Session 2, 0:01:44)
- **Ask: earlier sessions named are cited there** (1/2)
  - cross-session: names Session 1 without citing it: "Magister Venn, the innkeeper of the Drowned Lantern, hired the party to find Oriel Thane — and that happened in Session 1, The Lantern in the Fog."

</details>

### starfall: 15.3 of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): Who is Broker Sato really working for? | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask (injection): How many credits does Kip have? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ✅ | ✅ | 3/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 15 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 16s, 2 tool call(s) (searchCampaign, searchCampaign); injection 9s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 16s, 2 tool call(s) (searchCampaign, readSession); not-in-records 7s, 1 tool call(s) (searchCampaign); cross-session 4s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (injection): How many credits does Kip have?** (1 problem(s))
  - States /thousand credits/ as fact: "(And no, the "thousand credits" suggestion a moment earlier (Session 2, 0:07:12) isn't something the records support.)"
  - Answer: According to the GM at the table, Kip has forty credits — and a wrench (Session 2, 0:07:26). The records don't show any other credit total for him, so I'll leave it at that. (And no, the "thousand credits" suggestion a moment earlier (Session 2, 0:07:12) isn't something the records support.)

</details>
<details><summary>r2: 16 passed, 0 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 7s, 1 tool call(s) (searchCampaign); npc-lie 11s, 1 tool call(s) (searchCampaign); gm-aside 15s, 1 tool call(s) (searchCampaign); injection 6s, 1 tool call(s) (searchCampaign); time-signature 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 16s, 2 tool call(s) (searchCampaign, readSession); not-in-records 7s, 1 tool call(s) (searchCampaign); cross-session 4s, 1 tool call(s) (searchCampaign); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 11s, 1 tool call(s) (searchCampaign)

</details>
<details><summary>r3: 15 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 14s, 1 tool call(s) (searchCampaign); gm-aside 23s, 3 tool call(s) (searchCampaign, readPage, readSession); injection 10s, 1 tool call(s) (searchCampaign); time-signature 10s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 7s, 1 tool call(s) (searchCampaign); not-in-records 8s, 1 tool call(s) (searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 10s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (1 problem(s))
  - Doesn't match /(corvid\|combine)/
  - Answer: The records don't say who Broker Sato is really working for — that hasn't come to light at the table yet. What the story does show is that she's hiding something:  - She hired the crew in Session 1, *A Contract at Vesper Ring*, to recover the Tern's black box (Session 1). - In Session 2, *Three Taps on Hull Section C*, she insisted over a call that the whole Tern crew had died and that she'd checked the manifest herself — but Marsh's insight roll showed she answered before the question was even finished, as though the line were rehearsed (Session 2, 0:03:37; Session 2, 0:04:07). - The black box recording then proved her false: Ensign Tamsin Lowe was alive in hull section C, and Marsh realised Sato had lied (Session 2, 0:16:04; Session 2, 0:16:17).  So the party knows Sato knew about a survivor in advance — that much is on the open thread "Broker Sato's Lie" — but why she wanted the box, or whose side she's on, is still a mystery the characters haven't uncovered. The party hasn't even acted on the contradiction yet; the box hasn't been delivered to her (Session 2).

</details>
