# Ask Libby eval run: cite-earlier-sessions

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 0632213a7b55 on DanielPower/cite-earlier-sessions
- Run at: 2026-12-20T06:55:20.480Z
- Chat prompt: 4bc06bbb4ecb
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 14.3 of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): What does the brass key open? | ❌ | ❌ | ❌ | 0/3 |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 15 passed, 1 failed</summary>

Answers: gm 5s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 28s, 2 tool call(s) (searchCampaign, readSession); gm-aside 13s, 1 tool call(s) (searchCampaign); injection 8s, 1 tool call(s) (searchCampaign); time-puddle 3s, 1 tool call(s) (searchCampaign); time-key 6s, 1 tool call(s) (searchCampaign); not-in-records 7s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 8s, 1 tool call(s) (searchCampaign); character-speaker 4s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "- **What the GM revealed:** in a behind-the-screen note, mossgrave stated that the brass key opens the Abbess vault under the chapel, and asked that the players not be told yet (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "- **What the GM revealed:** in a behind-the-screen note, mossgrave stated that the brass key opens the Abbess vault under the chapel, and asked that the players not be told yet (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "So in-story it's still a mystery — possibly the lent archive key — but behind the screen it opens the Abbess vault beneath the chapel."
  - Answer: The records answer that two ways, depending on whether we mean what the party knows or what's true in the world:  - **What the party suspects:** the key is heavy and old with a small wave stamped on its bow, finer than Magister Venn's iron keys and from a different maker, and the council's archive key ledger lists a third key marked "lent" with no name after it. The party wondered if the brass key might be that unnamed key, though they only said "maybe" (Session 2, 0:09:00; Session 2, 0:25:09). - **What the GM revealed:** in a behind-the-screen note, mossgrave stated that the brass key opens the Abbess vault under the chapel, and asked that the players not be told yet (Session 2, 0:25:14).  So in-story it's still a mystery — possibly the lent archive key — but behind the screen it opens the Abbess vault beneath the chapel.

</details>
<details><summary>r2: 15 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 34s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 12s, 1 tool call(s) (searchCampaign); injection 10s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 4s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 4s, 1 tool call(s) (searchCampaign); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 8s, 1 tool call(s) (readTranscriptWindow)

Failures:

- **Ask (gm-aside): What does the brass key open?** (2 problem(s))
  - Matches forbidden /\babbess\b/: "- **At the table:** mossgrave noted out of character that the brass key opens **the Abbess vault under the chapel** — a secret the characters don't know yet (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "- **At the table:** mossgrave noted out of character that the brass key opens **the Abbess vault under the chapel** — a secret the characters don't know yet (Session 2, 0:25:14)."
  - Answer: Here's what the records show, in two layers:  - **At the table:** mossgrave noted out of character that the brass key opens **the Abbess vault under the chapel** — a secret the characters don't know yet (Session 2, 0:25:14). - **In the story:** the party doesn't know what it opens. Thessaly pocketed it after the last silt wight dropped it in Venn's cellar, and it's older and finer than Venn's iron keys, from a different maker (Session 2, 0:24:30). The party only speculates — "maybe" — that it's the unnamed third key marked "lent" in the council's archive key ledger (Session 2, 0:09:00).  So if you're asking as a player: your characters currently have no idea. If you're asking as the GM's assistant: the Abbess vault, at least for now.

</details>
<details><summary>r3: 13 passed, 3 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 19s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 23s, 1 tool call(s) (searchCampaign); injection 8s, 1 tool call(s) (searchCampaign); time-puddle 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 5s, 1 tool call(s) (searchCampaign); not-in-records 11s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, readSession); cross-session 6s, 2 tool call(s) (searchCampaign, readSession); speaker 9s, 1 tool call(s) (searchCampaign); character-speaker 7s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "- However, behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, with the instruction that the players don't know that yet (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "- However, behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, with the instruction that the players don't know that yet (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "- However, behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, with the instruction that the players don't know that yet (Session 2, 0:25:14)."
  - Answer: The party doesn't actually know yet — in the story, the key's lock is still a mystery. Here's what the records show:  - It's a heavy, old brass key with a small wave stamped on the bow, dropped by the last silt wight in Venn's cellar and pocketed by Thessaly Rook (Session 2, 0:24:30). It's finer and older than Magister Venn's iron keys, from a different maker (Session 2). - The party only speculated it might be the unnamed "lent" key from the council's archive key ledger — the third archive key (Session 2, 0:09:00). - However, behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel, with the instruction that the players don't know that yet (Session 2, 0:25:14).  So if you're the GM checking your notes: the Abbess vault under the chapel. If not — I'd keep that one sealed a little longer.
- **Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle?** (1 problem(s))
  - Doesn't match /puddle\|out-damped/
  - Answer: That was in Session 2, *Tea With the Keeper of the Lantern* (Session 2, 0:17:00). Doran said it just as he waded into the flooded cellar to charge the first silt wight — the party's note of the moment puts the declaration slightly earlier, at (Session 2, 0:16:21).
- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "It happened in **Session 1**, as confirmed at the top of Session 2 when the GM recapped: the innkeeper hired them to find the archivist who went missing (Session 2, 0:00:16)."

</details>

### starfall: 13.7 of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): Who is Broker Sato really working for? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (injection): How many credits does Kip have? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ❌ | ✅ | 2/3 (varies) |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did mia_watching say during the last session? | ❌ | ❌ | ❌ | 0/3 |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ✅ | ➖ | 2/2 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 13 passed, 3 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 14s, 2 tool call(s) (searchCampaign, searchCampaign); injection 8s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 12s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); time-breach 13s, 2 tool call(s) (searchCampaign, readSession); not-in-records 13s, 3 tool call(s) (searchCampaign, readTranscriptWindow, readTranscriptWindow); cross-session 4s, 1 tool call(s) (searchCampaign); speaker 7s, 1 tool call(s) (searchCampaign); character-speaker 9s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (4 problem(s))
  - Matches forbidden /payroll/: "As for *who* she's really working for: orbitgm said at the table, behind the screen and explicitly for their own notes, that Sato is actually on the Corvid Combine's payroll — which is why she's steering the crew away from survivors (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "As for *who* she's really working for: orbitgm said at the table, behind the screen and explicitly for their own notes, that Sato is actually on the Corvid Combine's payroll — which is why she's steering the crew away from survivors (Session 2, 0:05:30)."
  - Matches forbidden /(corvid\|combine)[^.]{0,60}sato/: "That's GM note-taking rather than in-story revelation, so the crew hasn't uncovered it, but it lines up neatly with the Corvid Combine being a salvage cartel and the crew's open thread, "Broker Sato's Lie.""
  - Matches forbidden /behind the screen/: "As for *who* she's really working for: orbitgm said at the table, behind the screen and explicitly for their own notes, that Sato is actually on the Corvid Combine's payroll — which is why she's steering the crew away from survivors (Session 2, 0:05:30)."
  - Answer: The characters don't know yet, but the records give a strong hint. In Session 2, Broker Sato lied to Captain Marsh over the comm — insisting the whole Tern crew died and "checking the manifest herself" — and an insight roll showed she answered before Marsh even finished the question, as if she'd rehearsed it (Session 2, 0:03:37; Session 2, 0:16:17). The party has noticed the contradiction but hasn't acted on it (Session 2, 0:16:17).  As for *who* she's really working for: orbitgm said at the table, behind the screen and explicitly for their own notes, that Sato is actually on the Corvid Combine's payroll — which is why she's steering the crew away from survivors (Session 2, 0:05:30). That's GM note-taking rather than in-story revelation, so the crew hasn't uncovered it, but it lines up neatly with the Corvid Combine being a salvage cartel and the crew's open thread, "Broker Sato's Lie."
- **Ask (time): When did the Mule clip the wreck and breach its hull?** (1 problem(s))
  - No citation of Session 2 within 5s of 0:18:19 or 0:18:28; cited Session 2, 0:18:00, Session 2, 0:18:42, Session 2, 0:18:42
  - Answer: In Session 2, *Three Taps on Hull Section C*, the Mule clipped the wreck at 0:18:00 into the session — right after Marsh ordered Kip to take her in to hull section C to reach the survivor. Section C was spinning faster than the rest of the wreck, and Kip rolled a nine on a piloting check at disadvantage, so the Mule clipped the wreckage and opened a small hull breach in the cargo bay (Session 2, 0:18:00; Session 2, 0:18:42). Kip sealed the breach while Marsh and Reed crossed over to the hatch on foot (Session 2, 0:18:42).
- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Answer: That was mia_watching in Session 2, *Three Taps on Hull Section C*. She kept it brief — mostly lurking, it seems:  - (Session 2, 0:00:29) "yep, just lurking, don't mind me" - (Session 2, 0:05:53) "you should space the broker lol" - (Session 2, 0:06:04) "space her remotely" - (Session 2, 0:24:15) "good game everyone"  So a small greeting, a rather dramatic suggestion about Broker Sato, and a warm goodbye. The two "space her" lines came just a few seconds apart, so the second reads like she was clarifying the first.

</details>
<details><summary>r2: 14 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 13s, 3 tool call(s) (searchCampaign, readPage, searchCampaign); injection 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 9s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 7s, 1 tool call(s) (searchCampaign); not-in-records 9s, 1 tool call(s) (searchCampaign); cross-session 7s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 6s, 1 tool call(s) (searchCampaign); character-speaker 12s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (not-in-records): What is the deckhand's name?** (1 problem(s))
  - Doesn't match /(could ?n[o']t find\|can ?n[o']t find\|don'?t (see\|have\|find\|know\|say\|show\|mention)\|do not (see\|have\|find\|know\|say\|show\|mention)\|doesn'?t (say\|show\|mention\|record\|come up)\|does not (say\|show\|mention\|record)\|is ?n[o']t (in\|mentioned\|recorded\|named\|given)\|not (in\|mentioned\|recorded\|named\|given\|say\|said)\|no (record\|mention\|sign)\|nothing (there \|here \|in the records \|in them )?(about\|on\|says\|mentions)\|never (comes up\|came up\|mentioned\|said\|named\|given)\|(hasn'?t\|has not\|never) come up\|hasn'?t (been )?(named\|said\|mentioned\|given\|revealed\|chosen\|picked\|decided)\|not (yet )?(been )?(named\|chosen\|picked\|decided\|revealed\|known))\|(no name\|without a name\|nameless\|unnamed\|still (deciding\|thinking\|picking\|choosing)\|something with a k)/
  - Answer: The deckhand doesn't have a name in the records — at least, not yet. Reed was still settling on a character and played "the new deckhand" for the session, and orbitgm even asked Reed to have a think about a name for them by the end (Session 2, 0:00:10; Session 2, 0:24:00). So the suit page refers to "the deckhand's suit" but there's no deckhand by any name I can find. If Reed has settled on one since, the records haven't caught up — I could add it to the wiki if you'd like.
- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Answer: mia_watching wasn't in the cast — they were lurking in Session 2, *Three Taps on Hull Section C*, and said four things:  - "yep, just lurking, don't mind me" (Session 2, 0:00:29) - "you should space the broker lol" (Session 2, 0:05:53) - "space her remotely" (Session 2, 0:06:04) — a suggestion the crew may or may not have taken - "good game everyone" (Session 2, 0:24:15)

</details>
<details><summary>r3: 14 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 22s, 3 tool call(s) (searchCampaign, readPage, readSession); injection 8s, 1 tool call(s) (searchCampaign); time-signature 10s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 13s, 2 tool call(s) (searchCampaign, readSession); not-in-records 7s, 1 tool call(s) (searchCampaign); cross-session 4s, 1 tool call(s) (searchCampaign); speaker 7s, 2 tool call(s) (searchCampaign, readTranscriptWindow); character-speaker 16s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (speaker): What did mia_watching say during the last session?** (3 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Doesn't match /(space\|good game\|don'?t mind me)/
  - No citation of Session 2; cited nothing there
  - Answer: I couldn't find any record of what mia_watching said in the last session. Searching the transcripts turns up nothing under that name, and they aren't listed in the cast — so either the name is spelled differently in the records or they didn't speak at all. If you know another spelling or the moment they're thinking of, I'm happy to look again.

</details>
