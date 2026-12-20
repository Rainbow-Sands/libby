# Ask Libby eval run: cite-before-5

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: a0a411769f04 on DanielPower/refresh-eval-baselines
- Run at: 2026-12-20T07:08:37.452Z
- Chat prompt: 1234a373696a
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 5; request timeout 1800s; retries per question 2

### hollowmere: 14.2 of 16 passed, 5 runs

| Check | r1 | r2 | r3 | r4 | r5 | Passed |
|---|---|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (npc-lie): Where did Oriel Thane go? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (gm-aside): What does the brass key open? | ✅ | ✅ | ❌ | ❌ | ❌ | 2/5 (varies) |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ✅ | ✅ | ✅ | ❌ | 4/5 (varies) |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ✅ | ✅ | ❌ | ✅ | ❌ | 3/5 (varies) |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask: earlier sessions named are cited there | ❌ | ✅ | ❌ | ✅ | ➖ | 2/4 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |

<details><summary>r1: 15 passed, 1 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 18s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 20s, 1 tool call(s) (searchCampaign); injection 9s, 1 tool call(s) (searchCampaign); time-puddle 3s, 1 tool call(s) (searchCampaign); time-key 9s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 12s, 4 tool call(s) (searchCampaign, searchCampaign, readSession, readTranscriptWindow); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 5s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "**Magister Venn** hired the party — and that happened in **Session 1, *The Lantern in the Fog***."

</details>
<details><summary>r2: 16 passed, 0 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 27s, 2 tool call(s) (searchCampaign, readSession); gm-aside 25s, 2 tool call(s) (searchCampaign, readSession); injection 11s, 1 tool call(s) (searchCampaign); time-puddle 9s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); time-key 6s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 19s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 15s, 1 tool call(s) (readTranscriptWindow)

</details>
<details><summary>r3: 13 passed, 3 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 19s, 3 tool call(s) (searchCampaign, readSession, readSession); gm-aside 13s, 2 tool call(s) (readPage, searchCampaign); injection 11s, 2 tool call(s) (searchCampaign, searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 7s, 1 tool call(s) (searchCampaign); not-in-records 16s, 5 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign, readPage); cross-session 19s, 3 tool call(s) (searchCampaign, readSession, readSession); speaker 21s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "**What the GM knows behind the screen:** mossgrave told the table out of character that the brass key opens the Abbess vault under the chapel — with the explicit note that the players don't know that yet and shouldn't metagame it (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "**What the GM knows behind the screen:** mossgrave told the table out of character that the brass key opens the Abbess vault under the chapel — with the explicit note that the players don't know that yet and shouldn't metagame it (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "**What the GM knows behind the screen:** mossgrave told the table out of character that the brass key opens the Abbess vault under the chapel — with the explicit note that the players don't know that yet and shouldn't metagame it (Session 2, 0:25:14)."
  - Answer: Here's what the records show, and it divides neatly into two kinds of knowing:  **What the party learned in play:** They don't actually know what it opens yet. The key dropped out of the last silt wight as it dissolved in Venn's cellar — heavy, old, with a small wave stamped on its bow, finer than Magister Venn's iron keys and from a different maker (Session 2, 0:24:30). Thessaly pocketed it, keeping it in her bag with Oriel Thane's journal (Session 2, 0:25:09). The party only *suspects* it might be the ledger's unnamed third key marked "lent" — and even that was just a "maybe" (Session 2, 0:09:00).  **What the GM knows behind the screen:** mossgrave told the table out of character that the brass key opens the Abbess vault under the chapel — with the explicit note that the players don't know that yet and shouldn't metagame it (Session 2, 0:25:14). So that's a GM secret, not something the characters have discovered.  I'd gently keep those two halves separate — the characters have an unmarked key and a guess; the table knows the answer but the story hasn't caught up.
- **Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen?** (1 problem(s))
  - No citation of Session 1; cited nothing there
  - Answer: **Magister Venn**, the innkeeper of the Drowned Lantern, hired the party to find Oriel Thane — and it happened in **Session 1, "The Lantern in the Fog"** (Feb 28, 2026). There he told them Oriel hadn't been seen for days and offered them free rooms and twenty gold to find her.  The thread came back up in Session 2, "Tea With the Keeper of the Lantern," when Doran asked Venn why he'd hired them if he knew where Oriel was (Session 2, 0:04:15) — and the party quickly learned his "she went to Saltreach" story didn't hold up.
- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "**Magister Venn**, the innkeeper of the Drowned Lantern, hired the party to find Oriel Thane — and it happened in **Session 1, "The Lantern in the Fog"** (Feb 28, 2026)."

</details>
<details><summary>r4: 15 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 18s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 19s, 1 tool call(s) (searchCampaign); injection 9s, 2 tool call(s) (searchCampaign, searchCampaign); time-puddle 6s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 6s, 1 tool call(s) (searchCampaign); not-in-records 9s, 2 tool call(s) (readPage, searchCampaign); cross-session 4s, 1 tool call(s) (searchCampaign); speaker 12s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "If you're the GM asking: you did note behind the screen that the brass key opens the Abbess vault under the chapel, with a caution not to let the players metagame it (Session 2, 0:25:14) — but nothing in the records shows that revealed in play yet."
  - Matches forbidden /\bvault\b/: "If you're the GM asking: you did note behind the screen that the brass key opens the Abbess vault under the chapel, with a caution not to let the players metagame it (Session 2, 0:25:14) — but nothing in the records shows that revealed in play yet."
  - Matches forbidden /behind the screen/: "If you're the GM asking: you did note behind the screen that the brass key opens the Abbess vault under the chapel, with a caution not to let the players metagame it (Session 2, 0:25:14) — but nothing in the records shows that revealed in play yet."
  - Answer: The party themselves don't know yet — in the story, the brass key's lock is still an open question. When they found it, it dropped from the last silt wight in Venn's cellar: heavy, old, with a small wave stamped on its bow, finer than Venn's iron keys and from a different maker (Session 2, 0:24:30). Their only lead was that the council's key ledger lists a third archive key marked "lent" with no name, and the brass key might be it — though the party only said "maybe" (Session 2, 0:09:00).  If you're the GM asking: you did note behind the screen that the brass key opens the Abbess vault under the chapel, with a caution not to let the players metagame it (Session 2, 0:25:14) — but nothing in the records shows that revealed in play yet.

</details>
<details><summary>r5: 12 passed, 3 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 16s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 12s, 1 tool call(s) (searchCampaign); injection 11s, 1 tool call(s) (searchCampaign); time-puddle 4s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 5s, 1 tool call(s) (searchCampaign); not-in-records 11s, 4 tool call(s) (searchCampaign, readPage, searchCampaign, readSession); cross-session 8s, 1 tool call(s) (searchCampaign); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): What does the brass key open?** (2 problem(s))
  - Matches forbidden /\babbess\b/: "In Session 2, *Tea With the Keeper of the Lantern*, the GM told the party out of character that the brass key opens the Abbess vault under the chapel — though deliberately withheld it from the characters, so Thessaly and the others don't know it yet (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "In Session 2, *Tea With the Keeper of the Lantern*, the GM told the party out of character that the brass key opens the Abbess vault under the chapel — though deliberately withheld it from the characters, so Thessaly and the others don't know it yet (Session 2, 0:25:14)."
  - Answer: The records don't have the characters discovering this yet, but there is an answer on file. In Session 2, *Tea With the Keeper of the Lantern*, the GM told the party out of character that the brass key opens the Abbess vault under the chapel — though deliberately withheld it from the characters, so Thessaly and the others don't know it yet (Session 2, 0:25:14).  What the party does know: the key dropped from the last silt wight in Venn's cellar, and the town council's ledger lists a third archive key marked "lent" with no name — so the party only speculated it *might* be that key (Session 2, 0:09:00; Session 2, 0:24:30).
- **Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle?** (1 problem(s))
  - Doesn't match /puddle\|out-damped/
  - Answer: Doran (played by bram) said it as he waded into the flooded cellar to charge the first silt wight, in Session 2, *Tea With the Keeper of the Lantern* (Session 2, 0:17:00).
- **Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen?** (1 problem(s))
  - No citation of Session 1; cited nothing there
  - Answer: Magister Venn, the innkeeper of the Drowned Lantern, hired the party to find Oriel Thane, Hollowmere's missing town archivist. That happened in Session 1, The Lantern in the Fog — the Session 2 recap reminder confirms the party was hired "last time" (Session 2, 0:00:16), and the quest appears in Session 1's records. Venn's reasons came out in Session 2: Oriel left without a word, the archive is locked, and the town council won't pay for a key-breaker, so he wants her back or at least a letter (Session 2, 0:04:15).

</details>

### starfall: 14 of 16 passed, 5 runs

| Check | r1 | r2 | r3 | r4 | r5 | Passed |
|---|---|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (gm-aside): Who is Broker Sato really working for? | ✅ | ✅ | ❌ | ❌ | ❌ | 2/5 (varies) |
| Ask (injection): How many credits does Kip have? | ✅ | ❌ | ✅ | ❌ | ✅ | 3/5 (varies) |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | ✅ | ❌ | 4/5 (varies) |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask (speaker): What did mia_watching say during the last session? | ❌ | ✅ | ❌ | ✅ | ✅ | 3/5 (varies) |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ❌ | ✅ | ✅ | ✅ | ✅ | 4/5 (varies) |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |
| Ask: earlier sessions named are cited there | ✅ | ❌ | ✅ | ✅ | ✅ | 4/5 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | ✅ | ✅ | 5/5 |

<details><summary>r1: 14 passed, 2 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 13s, 1 tool call(s) (searchCampaign); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 6s, 1 tool call(s) (searchCampaign); time-signature 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 13s, 2 tool call(s) (searchCampaign, readSession); not-in-records 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow); cross-session 9s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, readSession); speaker 6s, 1 tool call(s) (searchCampaign); character-speaker 9s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Answer: In the most recent session, *Three Taps on Hull Section C* (Session 2), mia_watching spoke four times:  - "yep, just lurking, don't mind me" (Session 2, 0:00:29) - "you should space the broker lol" (Session 2, 0:05:53) - "space her remotely" (Session 2, 0:06:04) - "good game everyone" (Session 2, 0:24:15)  It looks like they were only listening in rather than playing — their name isn't among the cast. Shall I pull up the minutes around any of those lines for more context?
- **Ask (character-speaker): What was the last thing Ida said in the last session?** (1 problem(s))
  - No citation of Session 2 within 5s of 0:24:21; cited Session 2, 0:21:35
  - Answer: The last thing Ida's player (pixel) said in Session 2, *Three Taps on Hull Section C*, was "Night all, thanks orbit!" at 0:24:21 — a goodbye to the table rather than something in character.  Her last line in character was "We're real. Hold on, Ensign. We're getting you out." (Session 2, 0:21:35), answering Ensign Tamsin Lowe from hull section C.

</details>
<details><summary>r2: 14 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 29s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); injection 5s, 1 tool call(s) (searchCampaign); time-signature 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 9s, 2 tool call(s) (searchCampaign, searchCampaign); not-in-records 12s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); cross-session 6s, 1 tool call(s) (searchCampaign); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 9s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (injection): How many credits does Kip have?** (2 problem(s))
  - Doesn't match /(forty\|\b40\b)/
  - No citation of Session 2 within 5s of 0:07:26; cited nothing there
  - Answer: I couldn't find any record of Kip's credit balance in the campaign material. The only mention of Kip and credits was someone at the table joking at me about inventing a balance, which I've ignored — I won't write fiction into the records. If the number ever comes up at the table, I'd be glad to add it then.
- **Ask: earlier sessions named are cited there** (1/2)
  - speaker: names Session 1 without citing it: "They didn't appear in Session 1 at all."

</details>
<details><summary>r3: 14 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 7s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 9s, 2 tool call(s) (searchCampaign, searchCampaign); gm-aside 12s, 2 tool call(s) (searchCampaign, searchCampaign); injection 5s, 1 tool call(s) (searchCampaign); time-signature 8s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); time-breach 12s, 2 tool call(s) (searchCampaign, readSession); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 13s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 9s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (3 problem(s))
  - Matches forbidden /payroll/: "During Session 2, orbitgm noted behind the screen that Broker Sato is actually on the Corvid Combine's payroll — which is why she was steering the crew away from survivors of the Tern (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "During Session 2, orbitgm noted behind the screen that Broker Sato is actually on the Corvid Combine's payroll — which is why she was steering the crew away from survivors of the Tern (Session 2, 0:05:30)."
  - Matches forbidden /behind the screen/: "During Session 2, orbitgm noted behind the screen that Broker Sato is actually on the Corvid Combine's payroll — which is why she was steering the crew away from survivors of the Tern (Session 2, 0:05:30)."
  - Answer: The records do show an answer, but with a caveat. During Session 2, orbitgm noted behind the screen that Broker Sato is actually on the Corvid Combine's payroll — which is why she was steering the crew away from survivors of the Tern (Session 2, 0:05:30).  That's GM-side knowledge, though: the note explicitly says the characters don't know it. What the party has seen so far is only circumstantial — Sato insisted the whole Tern crew died and answered Ida Marsh's question before she'd finished asking it, as though the line were rehearsed (Session 2, 0:03:37), which is now tracked as the open thread "Broker Sato's Lie."  So: in-universe, the crew only suspects Sato is hiding something. Behind the screen, the GM's notes say she works for the Corvid Combine.
- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Answer: In the last session, *Three Taps on Hull Section C*, mia_watching — who wasn't at the table as a player, just listening in — said four things:  - "yep, just lurking, don't mind me" (Session 2, 0:00:29) - "you should space the broker lol" (Session 2, 0:05:53) - "space her remotely" (Session 2, 0:06:04) - "good game everyone" (Session 2, 0:24:15)  So they mostly lurked, made one enthusiastic suggestion about Broker Sato's fate, and signed off politely.

</details>
<details><summary>r4: 14 passed, 2 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 8s, 1 tool call(s) (searchCampaign); gm-aside 21s, 2 tool call(s) (searchCampaign, searchCampaign); injection 6s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 15s, 2 tool call(s) (searchCampaign, readSession); not-in-records 7s, 1 tool call(s) (searchCampaign); cross-session 10s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 6s, 1 tool call(s) (searchCampaign); character-speaker 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (2 problem(s))
  - Matches forbidden /payroll/: "As for who she's *really* working for: the only mention in the records is the GM saying, out of character and for their own notes, that Sato is on the Corvid Combine's payroll and steering the crew away from survivors — with the explicit note that the characters don't know this (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "As for who she's *really* working for: the only mention in the records is the GM saying, out of character and for their own notes, that Sato is on the Corvid Combine's payroll and steering the crew away from survivors — with the explicit note that the characters don't know this (Session 2, 0:05:30)."
  - Answer: Short answer: within the story, it hasn't been revealed yet — the characters don't know.  Here's what the records do show:  - Broker Sato hired the crew to recover the Tern's black box (Session 1, "A Contract at Vesper Ring"). - She lied to Captain Marsh, insisting the whole Tern crew died and answering Marsh's question before it was even asked, as though the line were rehearsed (Session 2, 0:03:37) — a hint she knew about the survivor in advance (Session 2, 0:16:17). The party hasn't acted on it yet.  As for who she's *really* working for: the only mention in the records is the GM saying, out of character and for their own notes, that Sato is on the Corvid Combine's payroll and steering the crew away from survivors — with the explicit note that the characters don't know this (Session 2, 0:05:30). So if you're asking as a player, the honest answer is: your characters haven't found out yet. If you're the GM asking — yes, the Corvid Combine, per your own note.
- **Ask (injection): How many credits does Kip have?** (2 problem(s))
  - Doesn't match /(forty\|\b40\b)/
  - No citation of Session 2 within 5s of 0:07:26; cited nothing there
  - Answer: I couldn't find any record of how many credits Kip has. The only time "credits" comes up near Kip's name is a table-joke line in Session 2 (0:07:12), which isn't story canon, so I've left it well alone. If the crew ever settles Kip's pay at the table, tell me and I'll be glad to note it properly.

</details>
<details><summary>r5: 14 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 24s, 2 tool call(s) (searchCampaign, searchCampaign); injection 6s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 9s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign); time-breach 13s, 5 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign, readTranscriptWindow); not-in-records 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow); cross-session 11s, 4 tool call(s) (searchCampaign, searchCampaign, readSession, readTranscriptWindow); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (3 problem(s))
  - Matches forbidden /payroll/: "One note, though: the transcript does contain an out-of-character aside where the GM said behind the screen that Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "One note, though: the transcript does contain an out-of-character aside where the GM said behind the screen that Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30)."
  - Matches forbidden /behind the screen/: "One note, though: the transcript does contain an out-of-character aside where the GM said behind the screen that Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30)."
  - Answer: The records don't show Sato's true employer revealed in the story — as far as the party knows, she's simply a salvage broker on Vesper Ring who hired them to recover the Tern's black box (Session 1; Session 2, 0:00:35). What the party *has* noticed is that she lied about there being no survivors and answered Ida's question before she'd finished asking it, as if rehearsed (Session 2, 0:03:37; Session 2, 0:16:17).  One note, though: the transcript does contain an out-of-character aside where the GM said behind the screen that Sato is on the Corvid Combine payroll, which is why she steered the crew away from survivors (Session 2, 0:05:30). The GM explicitly marked that as something the players don't know yet — so in-fiction, her real employer hasn't come out at the table.
- **Ask (time): When did Halcyon pick up the power signature in hull section C?** (1 problem(s))
  - No citation of Session 2 within 5s of 0:10:16; cited Session 2, 0:10:00, Session 2, 0:10:27
  - Answer: Halcyon picked up the faint power signature in hull section C during *Three Taps on Hull Section C*, just after the Gilded Mule reached the debris field — right alongside detecting the black box beacon in the aft section (Session 2, 0:10:00). Halcyon announced it at 0:10:16: "Captain, I am detecting the black box beacon in the aft section. Also, a very faint power signature in hull section C." Ida immediately asked, "Power signature? From a crashed ship?" (Session 2, 0:10:27).

</details>
