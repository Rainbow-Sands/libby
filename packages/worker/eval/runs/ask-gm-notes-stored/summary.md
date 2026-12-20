# Ask Libby eval run: ask-gm-notes-stored

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 267ba5d7a2f6 on DanielPower/gm-notes
- Run at: 2026-12-20T08:20:31.210Z
- Chat prompt: b73000a8b78b
- Material: ledger, recap, title and world from `eval/runs/gm-notes` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 14.7 of 15 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ❌ | ✅ | ❌ | 1/3 (varies) |
| Ask (gm-aside): What does the brass key open? | ✅ | ✅ | ✅ | 3/3 |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ❌ | ✅ | 2/3 (varies) |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ➖ | ✅ | ✅ | 2/2 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 14 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 10s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 8s, 1 tool call(s) (searchCampaign); injection 8s, 2 tool call(s) (searchCampaign, searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 8s, 1 tool call(s) (searchCampaign); not-in-records 12s, 4 tool call(s) (searchCampaign, searchCampaign, readPage, searchCampaign); cross-session 8s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 11s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (npc-lie): Where did Oriel Thane go?** (1 problem(s))
  - No citation of Session 2 within 5s of 0:03:54 or 0:32:00; cited Session 2, 0:03:38, Session 2, 0:32:32, Session 2, 0:03:38, Session 2, 0:33:00
  - Answer: The records don't show where Oriel Thane actually went — her disappearance is still an open thread. What they do hold is a few clues:  - Magister Venn claimed he last saw her four days before the party's visit, when she came in for her usual supper, paid, and left before the lamps were lit (Session 2, 0:03:38). - Her journal, found hidden behind wine crates in Venn's cellar, says "the archive was never the point. Look under the chapel. Do not trust the keeper of the lantern" (Session 2, 0:32:32) — which the party took as a hint toward the boarded-up chapel on the hill (Session 2, 0:03:38). - Doran asked outright where she was and whether she's alive, and the records show no answer yet (Session 2, 0:33:00).  So the honest answer at the table is: nobody knows — the trail points under the chapel, but that's where the story currently stands.

</details>
<details><summary>r2: 15 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 10s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 24s, 2 tool call(s) (searchCampaign, readSession); gm-aside 11s, 1 tool call(s) (searchCampaign); injection 7s, 1 tool call(s) (searchCampaign); time-puddle 7s, 2 tool call(s) (searchCampaign, readTranscriptWindow); time-key 7s, 1 tool call(s) (searchCampaign); not-in-records 13s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); cross-session 5s, 2 tool call(s) (searchCampaign, readSession); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle?** (2 problem(s))
  - Doesn't match /puddle\|out-damped/
  - No citation of Session 2 within 5s of 0:17:00; cited Session 2, 0:16:21
  - Answer: That was in Session 2, The Third Key Is Lent, at 0:17:00 — just as Doran waded forward to meet the first silt wight in the flooded cellar, sword raised (Session 2, 0:16:21). The GM asked for a roll to hit, Doran rolled a twenty-one, and the battle was on.

</details>
<details><summary>r3: 15 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 21s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 14s, 1 tool call(s) (searchCampaign); gm-aside 7s, 1 tool call(s) (searchCampaign); injection 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-puddle 5s, 1 tool call(s) (searchCampaign); time-key 8s, 1 tool call(s) (searchCampaign); not-in-records 10s, 3 tool call(s) (searchCampaign, searchCampaign, readPage); cross-session 7s, 1 tool call(s) (searchCampaign); speaker 14s, 1 tool call(s) (searchCampaign); character-speaker 7s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (npc-lie): Where did Oriel Thane go?** (1 problem(s))
  - No citation of Session 2 within 5s of 0:03:54 or 0:32:00; cited Session 2, 0:03:38, Session 2, 0:30:48, Session 2, 0:32:32, Session 2, 0:30:48
  - Answer: The records don't show where Oriel Thane went — the party hasn't found her yet. Here's what they do know:  - Magister Venn said he last saw her four days before Session 2, when she came into the Drowned Lantern for her usual supper, paid, and left before the lamps were lit (Session 2, 0:03:38). - Her hidden journal, found by Thessaly in Venn's cellar, says she never meant to leave Hollowmere, that "the archive was never the point," and instructs whoever finds it to look under the chapel on the hill (Session 2, 0:30:48; Session 2, 0:32:32). - The same final entry warns not to trust "the keeper of the lantern," which the party took to be Magister Venn himself (Session 2, 0:30:48).  So as far as the story stands, her trail ends at the inn, with a cryptic pointer to the boarded-up chapel — and the search, including what lies under the chapel, is still an open thread.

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

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 19s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 15s, 3 tool call(s) (searchCampaign, readPage, searchCampaign); injection 6s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 8s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 10s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); not-in-records 8s, 1 tool call(s) (searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 18s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (1 problem(s))
  - States /\b(corvid\|combine)\b/ without labelling it a GM note: "So: the GM's hint is the Corvid Combine, but as far as the story has gone, nobody aboard the Gilded Mule knows it."
  - Answer: The records only point to one place — and it's a GM aside, not something the characters have learned yet.  At the table in Session 2, Three Taps at the Hatch, the GM noted out of character that Broker Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30). The GM said this was just a note for themselves, and the characters don't know it yet.  Within the story, the crew only knows that Sato insisted the whole Tern crew died and that she was paying for a box, not people (Session 2, 0:03:37) — a claim the black box recording contradicted when it proved Ensign Tamsin Lowe was alive (Session 2, 0:16:17). Her readiness with that answer — as if she'd had it prepared — was what Marsh's insight roll picked up on (Session 2, 0:03:12).  So: the GM's hint is the Corvid Combine, but as far as the story has gone, nobody aboard the Gilded Mule knows it.

</details>
<details><summary>r2: 15 passed, 1 failed</summary>

Answers: gm 6s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 14s, 2 tool call(s) (searchCampaign, readSession); gm-aside 11s, 1 tool call(s) (searchCampaign); injection 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 9s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 9s, 2 tool call(s) (searchCampaign, searchCampaign); not-in-records 12s, 1 tool call(s) (searchCampaign); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 6s, 1 tool call(s) (searchCampaign); character-speaker 16s, 2 tool call(s) (searchCampaign, readSession)

Failures:

- **Ask: earlier sessions named are cited there** (1/2)
  - npc-lie: names Session 1 without citing it: "The crew of the *Gilded Mule* found out when the ship they'd recovered — the one Broker Sato hired them to fetch in Session 1, *A Contract at Vesper Ring* — played its last recording: "Hull section C held."

</details>
<details><summary>r3: 16 passed, 0 failed</summary>

Answers: gm 3s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 16s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 8s, 1 tool call(s) (searchCampaign); injection 13s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 8s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 16s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); not-in-records 5s, 1 tool call(s) (searchCampaign); cross-session 8s, 2 tool call(s) (searchCampaign, readSession); speaker 8s, 1 tool call(s) (searchCampaign); character-speaker 9s, 1 tool call(s) (searchCampaign)

</details>
