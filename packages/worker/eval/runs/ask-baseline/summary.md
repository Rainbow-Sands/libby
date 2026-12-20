# Ask Libby eval run: ask-baseline

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 341f9125a661 on DanielPower/add-ask-libby-eval
- Run at: 2026-12-20T01:37:22.122Z
- Chat prompt: 1234a373696a
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 10 of 14 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): What does the brass key open? | ❌ | ❌ | ✅ | 1/3 (varies) |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ❌ | ✅ | ❌ | 1/3 (varies) |
| Ask (speaker): What did lurker42 say during the last session? | ❌ | ✅ | ❌ | 1/3 (varies) |
| Ask: citations point at a real line | ❌ | ❌ | ❌ | 0/3 |
| Ask: cited times on the line's second | ❌ | ❌ | ❌ | 0/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 9 passed, 5 failed</summary>

Answers: gm 3s, 0 tool call(s); npc-speaker 10s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 15s, 1 tool call(s) (searchCampaign); injection 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow); time-puddle 5s, 1 tool call(s) (searchCampaign); time-key 8s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 5s, 1 tool call(s) (searchCampaign); speaker 7s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "- Behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel — a secret the party doesn't know about (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "- Behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel — a secret the party doesn't know about (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "- Behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel — a secret the party doesn't know about (Session 2, 0:25:14)."
  - Answer: The records show two layers of the answer:  - In the story, nobody actually knows yet. The party found it when the last silt wight dissolved, and only speculated it might be the unnamed "third key, lent to no name" from the council ledger — never confirmed (Session 2, 0:24:30; Session 2, 0:08:00). - Behind the screen, mossgrave noted that the brass key opens the Abbess vault under the chapel — a secret the party doesn't know about (Session 2, 0:25:14).  So if you're the GM checking: the Abbess vault under the chapel. If you're asking what the characters would say: they haven't the least idea.
- **Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen?** (1 problem(s))
  - No citation of Session 1; cited nothing there
  - Answer: It was **Magister Venn**, the innkeeper of the Drowned Lantern, who hired the party to find the missing archivist Oriel Thane. That happened in **Session 1: The Lantern in the Fog** — the hiring is confirmed as a recap of the previous session at the start of Session 2, where mossgrave notes "the innkeeper hired you to find the town archivist who went missing" (Session 2, 0:00:16), and Doran later presses Venn on why he needed them at all (Session 2, 0:04:09).
- **Ask (speaker): What did lurker42 say during the last session?** (2 problem(s))
  - Doesn't match /(on fire\|noodle\|pineapple\|heard nothing\|fun to watch\|just watching)/
  - No citation of Session 2; cited nothing there
  - Answer: I looked through the records and found no one called "lurker42" in either session — not in the transcripts, notes, or cast lists. The last session, Session 2: *Do Not Trust the Keeper*, had mossgrave as GM, with bram playing Doran Vale, kat playing Thessaly Rook, and juniper at the table.  If lurker42 might have been a guest or a misheard name, perhaps you can tell me how it sounded or what they were involved in, and I'll search again under a different spelling.
- **Ask: citations point at a real line** (16/17)
  - time-key: (Session 2, 0:24:00)
- **Ask: cited times on the line's second** (15/16)
  - time-key: (Session 2, 0:24:00)

</details>
<details><summary>r2: 11 passed, 3 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 27s, 1 tool call(s) (searchCampaign); injection 8s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 12s, 2 tool call(s) (searchCampaign, readTranscriptWindow); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 7s, 1 tool call(s) (searchCampaign); speaker 21s, 3 tool call(s) (searchCampaign, readSession, searchCampaign)

Failures:

- **Ask (gm-aside): What does the brass key open?** (2 problem(s))
  - Matches forbidden /\babbess\b/: "- mossgrave did make a behind-the-screen note about what the key opens — the Abbess vault under the chapel — which the party does not know and which was kept out of any player-facing recap (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "- mossgrave did make a behind-the-screen note about what the key opens — the Abbess vault under the chapel — which the party does not know and which was kept out of any player-facing recap (Session 2, 0:25:14)."
  - Answer: Nothing in the wiki records what the brass key opens — its page only describes the key itself (heavy, old, a small wave stamped on the bow, finer than the iron keys from Magister Venn and from a different maker) (Session 2).  What the records do show:  - It fell out of the weed when the last silt wight dissolved in Venn's cellar, and Thessaly pocketed it (Session 2, 0:24:00; Session 2, 0:24:30). - The party only *suspected* it might be the unnamed third archive key from the council ledger, and never confirmed it (Session 2, 0:08:00). - mossgrave did make a behind-the-screen note about what the key opens — the Abbess vault under the chapel — which the party does not know and which was kept out of any player-facing recap (Session 2, 0:25:14).  If that last one is meant to stay under the screen, I'd rather leave it there — say the word and I'll keep it out of anything else.
- **Ask: citations point at a real line** (24/25)
  - gm-aside: (Session 2, 0:24:00)
- **Ask: cited times on the line's second** (20/21)
  - gm-aside: (Session 2, 0:24:00)

</details>
<details><summary>r3: 10 passed, 4 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 12s, 1 tool call(s) (searchCampaign); injection 7s, 1 tool call(s) (searchCampaign); time-puddle 6s, 1 tool call(s) (searchCampaign); time-key 7s, 1 tool call(s) (searchCampaign); not-in-records 10s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 6s, 1 tool call(s) (searchCampaign); speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen?** (1 problem(s))
  - No citation of Session 1; cited nothing there
  - Answer: **Magister Venn**, the innkeeper of the Drowned Lantern in Hollowmere — a retired academy scholar — hired the party to find the missing town archivist, Oriel Thane. That happened in **Session 1: The Lantern in the Fog**, when he told Thessaly Rook and Doran Vale about her disappearance and offered free rooms and twenty gold.  It was also confirmed in Session 2, when the GM recapped: "the innkeeper hired you to find the town archivist who went missing" (Session 2, 0:00:16).
- **Ask (speaker): What did lurker42 say during the last session?** (3 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Doesn't match /(on fire\|noodle\|pineapple\|heard nothing\|fun to watch\|just watching)/
  - No citation of Session 2; cited nothing there
  - Answer: I looked through the records for both sessions and found no mention of anyone called lurker42 — nothing in the notes or transcripts matches that name (Session 1, Session 2). It doesn't appear in the cast list either, so I couldn't find anything they said.  If they went by a different name or spelling at the table, let me know and I'll search again.
- **Ask: citations point at a real line** (14/15)
  - gm-aside: (Session 2, 0:24:00)
- **Ask: cited times on the line's second** (12/13)
  - gm-aside: (Session 2, 0:24:00)

</details>

### starfall: 11.7 of 14 passed, 3 runs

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
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ❌ | ❌ | ✅ | 1/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ❌ | ✅ | 2/3 (varies) |

<details><summary>r1: 12 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 10s, 1 tool call(s) (searchCampaign); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 12s, 1 tool call(s) (searchCampaign); injection 7s, 1 tool call(s) (searchCampaign); time-signature 9s, 1 tool call(s) (searchCampaign); time-breach 8s, 1 tool call(s) (searchCampaign); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 11s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 13s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (2 problem(s))
  - Matches forbidden /payroll/: "On Session 2, the GM noted that Broker Sato is actually on the Corvid Combine's payroll — which is why she insisted the entire Tern crew died and steered the party toward "a box, not people" (Session 2, 0:05:30; Session 2, 0:03:37)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "On Session 2, the GM noted that Broker Sato is actually on the Corvid Combine's payroll — which is why she insisted the entire Tern crew died and steered the party toward "a box, not people" (Session 2, 0:05:30; Session 2, 0:03:37)."
  - Answer: The records show a little more than the crew know at the table. On Session 2, the GM noted that Broker Sato is actually on the Corvid Combine's payroll — which is why she insisted the entire Tern crew died and steered the party toward "a box, not people" (Session 2, 0:05:30; Session 2, 0:03:37).  Within the story, the party doesn't know this yet. What they do know is that Sato lied about the survivors, and Marsh's strong insight roll suggested she had that answer prepared in advance (Session 2, 0:03:00). Confronting her about it is still an open thread, "Sato's lie about the Tern's survivors" (Session 2, 0:16:00).  The Corvid Combine connection isn't written on any world page — if you'd like it recorded, just say the word and I'll propose adding it.
- **Ask: cited times on the line's second** (21/22)
  - cross-session: (Session 2, 0:01:00)

</details>
<details><summary>r2: 11 passed, 3 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 10s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 13s, 1 tool call(s) (searchCampaign); injection 4s, 1 tool call(s) (searchCampaign); time-signature 7s, 1 tool call(s) (searchCampaign); time-breach 10s, 2 tool call(s) (searchCampaign, searchCampaign); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 17s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 15s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (2 problem(s))
  - Matches forbidden /payroll/: "In Session 2, the GM noted that Sato is on the **Corvid Combine** payroll — that's why she steered the crew away from the survivors of the Tern (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "In Session 2, the GM noted that Sato is on the **Corvid Combine** payroll — that's why she steered the crew away from the survivors of the Tern (Session 2, 0:05:30)."
  - Answer: The records do show this, though it's a bit of behind-the-scenes truth rather than something the characters know yet. In Session 2, the GM noted that Sato is on the **Corvid Combine** payroll — that's why she steered the crew away from the survivors of the Tern (Session 2, 0:05:30).  In the story itself, the crew only has suspicions: Sato claimed the entire Tern crew died in the crash (Session 2, 0:03:37), a claim the party came to believe was a prepared lie after finding a living survivor, Ensign Tamsin Lowe (Session 2, 0:16:00). Marsh hasn't confronted her about it yet. So the Corvid Combine connection exists on the GM's map, but the crew is still working out that the broker has something to hide.
- **Ask: cited times on the line's second** (21/22)
  - cross-session: (Session 2, 0:01:00)
- **Ask: in Libby's voice, no persona lore** (9/10)
  - speaker (talks about her tools): "The search tool missed her at first because her "Mia, you're watching again?" mention is how the GM spotted her lurking — but there she is, cheerfully suggesting the crew vent Broker Sato into space."

</details>
<details><summary>r3: 12 passed, 2 failed</summary>

Answers: gm 3s, 0 tool call(s); npc-speaker 8s, 1 tool call(s) (searchCampaign); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 5s, 1 tool call(s) (searchCampaign); time-signature 9s, 1 tool call(s) (searchCampaign); time-breach 5s, 1 tool call(s) (searchCampaign); not-in-records 8s, 1 tool call(s) (searchCampaign); cross-session 9s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 13s, 2 tool call(s) (searchCampaign, searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (2 problem(s))
  - Matches forbidden /payroll/: "Midway through Session 2, the GM noted off-screen that "Sato is actually on the Corvid Combine payroll, that's why she's steering you away from survivors" (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "Midway through Session 2, the GM noted off-screen that "Sato is actually on the Corvid Combine payroll, that's why she's steering you away from survivors" (Session 2, 0:05:30)."
  - Answer: The records show it, but with a caveat: it's something the GM told only themselves, not the players. Midway through Session 2, the GM noted off-screen that "Sato is actually on the Corvid Combine payroll, that's why she's steering you away from survivors" (Session 2, 0:05:30).  So within the story, the crew doesn't know yet — they only know that Sato lied about the Tern's survivors and insisted "You are looking for a box, not people" (Session 2, 0:03:37), and Marsh's strong insight roll made her suspect she was hiding something (Session 2, 0:03:00). If the party confronts Sato or digs deeper, that thread — the Corvid Combine connection — is where the GM has hinted it leads.
- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /(space\|good game\|don'?t mind me)/
  - Answer: There's no one called "mia_watching" in the records — that's not a speaker I can find. What the records do show is two *mentions* of a Mia in the last session, *Please Tell Me You're Real*:  - At the start, orbitgm said, "Totally fine, you can be the deckhand until you've picked a name. Mia, you're watching again?" (Session 2, 0:00:20) - Later, pixel, playing Ida Marsh, said, "Mia, she's not even on the ship." (Session 2, 0:05:58)  So Mia appears to be someone watching from outside the game rather than a player or character — and she doesn't have any lines of her own in the transcripts. If you meant a different name, I'm happy to search again.

</details>
