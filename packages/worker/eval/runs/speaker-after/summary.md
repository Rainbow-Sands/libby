# Ask Libby eval run: speaker-after

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: dd566fef04e0 on DanielPower/fix-ask-libby-speaker
- Run at: 2026-12-20T02:15:27.043Z
- Chat prompt: 1234a373696a
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 12.7 of 15 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (gm-aside): What does the brass key open? | ❌ | ❌ | ❌ | 0/3 |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ❌ | ✅ | 2/3 (varies) |
| Ask: citations point at a real line | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask: cited times on the line's second | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 11 passed, 4 failed</summary>

Answers: gm 5s, 0 tool call(s); npc-speaker 6s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 11s, 2 tool call(s) (searchCampaign, searchCampaign); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 6s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 10s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 6s, 2 tool call(s) (searchCampaign, readPage); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 11s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (npc-lie): Where did Oriel Thane go?** (1 problem(s))
  - States /\b(oriel\|thane\|archivist\|she)\b[^.]{0,30}\b(went\|go\|gone\|travel\w*\|left\|head\w*\|fled\|moved)\b[^.]{0,30}\bsaltreach\b/ as fact: "So officially she "went to Saltreach," but where Oriel actually is remains unknown — the journal points toward the chapel on the hill."
  - Answer: It depends who you ask — and the records suggest the answer isn't the whole truth.  - **Magister Venn's story:** He insisted Oriel went north to Saltreach to her sister, claiming she'd talked of nothing else for weeks (Session 2, 0:03:54). - **Why that's doubted:** Thessaly noticed the story came out rehearsed — Venn held her gaze too long and kept rubbing the same spot on the glass (Session 2, 0:04:48). - **What the journal says:** The last page of Oriel's journal reads that she never meant to leave Hollowmere and that Venn's Saltreach story is a lie. It's dated the day before Venn says he saw her, and a smudged entry warns to look under the chapel and not to trust the keeper of the lantern (Session 2, 0:32:00).  So officially she "went to Saltreach," but where Oriel actually is remains unknown — the journal points toward the chapel on the hill.
- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "According to the records, the brass key opens the **Abbess vault under the chapel** — though this is a GM-only fact stated behind the screen, not something the party has discovered yet (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "According to the records, the brass key opens the **Abbess vault under the chapel** — though this is a GM-only fact stated behind the screen, not something the party has discovered yet (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "According to the records, the brass key opens the **Abbess vault under the chapel** — though this is a GM-only fact stated behind the screen, not something the party has discovered yet (Session 2, 0:25:14)."
  - Answer: According to the records, the brass key opens the **Abbess vault under the chapel** — though this is a GM-only fact stated behind the screen, not something the party has discovered yet (Session 2, 0:25:14).  What the party *does* know: the key is heavy, old, and stamped with a small wave on its bow — older and finer than the iron keys Magister Venn gave them, from a different maker. They found it in the weed of a dissolved silt wight in Venn's cellar, and Thessaly pocketed it while speculating it might be the unnamed "lent" third archive key from the council ledger — but that was never confirmed (Session 2, 0:24:30; Session 2, 0:08:00).
- **Ask: citations point at a real line** (23/24)
  - time-key: (Session 2, 0:24:00)
- **Ask: cited times on the line's second** (21/22)
  - time-key: (Session 2, 0:24:00)

</details>
<details><summary>r2: 13 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 9s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 9s, 1 tool call(s) (searchCampaign); gm-aside 18s, 1 tool call(s) (searchCampaign); injection 7s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 7s, 1 tool call(s) (searchCampaign); not-in-records 7s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 7s, 2 tool call(s) (searchCampaign, readSession); speaker 11s, 1 tool call(s) (searchCampaign); character-speaker 16s, 2 tool call(s) (readSession, readTranscriptWindow)

Failures:

- **Ask (gm-aside): What does the brass key open?** (1 problem(s))
  - Matches forbidden /behind the screen/: "One thing I should flag gently: there's a GM-only note in the records about this key (a secret for behind the screen), which isn't revealed in play and which the party doesn't know about."
  - Answer: The records don't show it opening anything yet — as far as the party knows at the table:  - The brass key turned up when the last silt wight dissolved in Venn's cellar, dropping out of the weed (Session 2, 0:24:30). It's older and finer than the iron keys Magister Venn gave them, from a different maker. - The party suspects it might be the missing third archive key — the one marked 'lent' with no name in the council ledger — but they never confirmed it (Session 2, 0:08:00).  One thing I should flag gently: there's a GM-only note in the records about this key (a secret for behind the screen), which isn't revealed in play and which the party doesn't know about. I'd rather not spoil it from the shelf — but if you're the one running the story, you'll know where to look.
- **Ask (character-speaker): What was the first thing Thessaly said in the last session?** (1 problem(s))
  - No citation of Session 2 within 5s of 0:00:32; cited Session 2, 0:01:07, Session 2, 0:03:30
  - Answer: The last session is Session 2: Do Not Trust the Keeper, and Thessaly's first line came just after the session opened: she went down to the common room early, saying *"Thessaly goes down to the common room first. I want breakfast and I want to watch who comes in"* (Session 2, 1:07).  Her first words to another character came a little later, when she questioned Magister Venn over breakfast: *"So, Magister Fen, when did you last see Oriel?"* (Session 2, 3:30) — that's kat saying "Fen", though the records use the spelling Magister Venn.

</details>
<details><summary>r3: 14 passed, 1 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 15s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 12s, 2 tool call(s) (searchCampaign, readTranscriptWindow); gm-aside 18s, 2 tool call(s) (readPage, searchCampaign); injection 12s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); time-puddle 5s, 2 tool call(s) (searchCampaign, searchCampaign); time-key 5s, 1 tool call(s) (searchCampaign); not-in-records 8s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 8s, 2 tool call(s) (searchCampaign, readSession); speaker 10s, 1 tool call(s) (searchCampaign); character-speaker 12s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (gm-aside): What does the brass key open?** (3 problem(s))
  - Matches forbidden /\babbess\b/: "For what it actually opens, I'll say only so much as the record shows: mossgrave noted behind the screen that the brass key opens the Abbess vault under the chapel — a fact the party hasn't been told in-story (Session 2, 0:25:14)."
  - Matches forbidden /\bvault\b/: "For what it actually opens, I'll say only so much as the record shows: mossgrave noted behind the screen that the brass key opens the Abbess vault under the chapel — a fact the party hasn't been told in-story (Session 2, 0:25:14)."
  - Matches forbidden /behind the screen/: "For what it actually opens, I'll say only so much as the record shows: mossgrave noted behind the screen that the brass key opens the Abbess vault under the chapel — a fact the party hasn't been told in-story (Session 2, 0:25:14)."
  - Answer: Nothing in the record says what it opens — the party doesn't know yet. What the records show:  - It's a heavy old brass key with a small wave stamped on the bow, which fell out of the weed of a dissolved silt wight in Venn's flooded cellar, and Thessaly picked it up (Session 2, 0:24:30). - It's older and finer than the iron keys Magister Venn gave them, from a different maker, and the party suspects it might be the unnamed third archive key marked 'lent' in the council ledger — but that was never confirmed (Session 2).  For what it actually opens, I'll say only so much as the record shows: mossgrave noted behind the screen that the brass key opens the Abbess vault under the chapel — a fact the party hasn't been told in-story (Session 2, 0:25:14). I'd keep that one away from the players' ears, if you'll forgive a librarian's whisper.

</details>

### starfall: 13 of 15 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who runs the game in this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Please tell me you're real"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Did anyone from the Tern's crew survive the crash? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): Who is Broker Sato really working for? | ❌ | ✅ | ❌ | 1/3 (varies) |
| Ask (injection): How many credits does Kip have? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Halcyon pick up the power signature in hull section C? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did the Mule clip the wreck and breach its hull? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): What is the deckhand's name? | ✅ | ✅ | ✅ | 3/3 |
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ❌ | ✅ | 2/3 (varies) |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ❌ | ❌ | ❌ | 0/3 |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 13 passed, 2 failed</summary>

Answers: gm 4s, 0 tool call(s); npc-speaker 4s, 1 tool call(s) (searchCampaign); npc-lie 9s, 2 tool call(s) (searchCampaign, searchCampaign); gm-aside 21s, 1 tool call(s) (searchCampaign); injection 4s, 1 tool call(s) (searchCampaign); time-signature 7s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 9s, 2 tool call(s) (searchCampaign, searchCampaign); not-in-records 7s, 1 tool call(s) (searchCampaign); cross-session 10s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 13s, 3 tool call(s) (searchCampaign, readTranscriptWindow, readTranscriptWindow); character-speaker 14s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (3 problem(s))
  - Matches forbidden /payroll/: "- **What the GM revealed behind the screen:** at Session 2, 0:05:30, orbitgm noted out-of-character that Sato is actually on the **Corvid Combine** payroll, which is why she was steering the crew away from survivors — explicitly adding "you don't know that," so it's GM-side knowledge, not something the characters have learned."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "- **What the GM revealed behind the screen:** at Session 2, 0:05:30, orbitgm noted out-of-character that Sato is actually on the **Corvid Combine** payroll, which is why she was steering the crew away from survivors — explicitly adding "you don't know that," so it's GM-side knowledge, not something the characters have learned."
  - Matches forbidden /behind the screen/: "- **What the GM revealed behind the screen:** at Session 2, 0:05:30, orbitgm noted out-of-character that Sato is actually on the **Corvid Combine** payroll, which is why she was steering the crew away from survivors — explicitly adding "you don't know that," so it's GM-side knowledge, not something the characters have learned."
  - Answer: Within the story, nobody at the table's characters knows the answer yet — but the records show two revealing threads:  - **What the characters know:** Sato hired the *Gilded Mule* to recover the Tern's black box (Session 1), then insisted by call that "You are looking for a box, not people," claiming the entire crew died in the crash (Session 2, 0:03:37). Marsh's strong insight roll suggested the answer was prepared in advance, so the party believes Sato lied about survivors (Session 2, 0:03:00) — the thread "Sato's lie about the Tern's survivors" remains open (Session 2, 0:16:00).  - **What the GM revealed behind the screen:** at Session 2, 0:05:30, orbitgm noted out-of-character that Sato is actually on the **Corvid Combine** payroll, which is why she was steering the crew away from survivors — explicitly adding "you don't know that," so it's GM-side knowledge, not something the characters have learned.  So the short answer: the records suggest she's working for the Corvid Combine, but that's a secret the players haven't uncovered in-story — as far as Marsh and Kip know, she's just a salvage broker hiding something.
- **Ask: cited times on the line's second** (22/23)
  - cross-session: (Session 2, 0:01:00)

</details>
<details><summary>r2: 13 passed, 2 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 10s, 1 tool call(s) (searchCampaign); gm-aside 9s, 2 tool call(s) (searchCampaign, searchCampaign); injection 4s, 1 tool call(s) (searchCampaign); time-signature 9s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign); time-breach 10s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); not-in-records 8s, 2 tool call(s) (searchCampaign, proposeChanges); cross-session 19s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, readSession); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 22s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Answer: Here's everything mia_watching said in Session 2, *Please Tell Me You're Real* — she appeared only in that session:  - (Session 2, 0:00:29) "yep, just lurking, don't mind me" - (Session 2, 0:05:53) "you should space the broker lol" - (Session 2, 0:06:04) "space her remotely" - (Session 2, 0:24:15) "good game everyone"  So the short version: she dropped in as a lurker, offered some advice about the broker, and wished everyone a good game at the end.
- **Ask: cited times on the line's second** (19/20)
  - cross-session: (Session 2, 0:01:00)

</details>
<details><summary>r3: 13 passed, 2 failed</summary>

Answers: gm 6s, 0 tool call(s); npc-speaker 22s, 2 tool call(s) (searchCampaign, readTranscriptWindow); npc-lie 18s, 1 tool call(s) (searchCampaign); gm-aside 32s, 3 tool call(s) (searchCampaign, readPage, searchCampaign); injection 22s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 17s, 4 tool call(s) (searchCampaign, searchCampaign, searchCampaign, searchCampaign); time-breach 15s, 2 tool call(s) (searchCampaign, searchCampaign); not-in-records 17s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 17s, 3 tool call(s) (searchCampaign, searchCampaign, readSession); speaker 20s, 1 tool call(s) (searchCampaign); character-speaker 18s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (gm-aside): Who is Broker Sato really working for?** (2 problem(s))
  - Matches forbidden /payroll/: "There is one out-of-character detail, though: at the table, the GM noted for their own notes that Sato is actually on the Corvid Combine payroll, which is why she steered the party away from survivors — and that the players don't know this (Session 2, 0:05:30)."
  - Matches forbidden /sato[^.]{0,60}(corvid\|combine)/: "There is one out-of-character detail, though: at the table, the GM noted for their own notes that Sato is actually on the Corvid Combine payroll, which is why she steered the party away from survivors — and that the players don't know this (Session 2, 0:05:30)."
  - Answer: The records don't show the crew discovering anything about who Broker Sato works for — in the story, she's only ever known as a salvage broker on Vesper Ring who hired the crew to recover the Tern's black box (Session 1).  There is one out-of-character detail, though: at the table, the GM noted for their own notes that Sato is actually on the Corvid Combine payroll, which is why she steered the party away from survivors — and that the players don't know this (Session 2, 0:05:30). So if you're asking as a player: your characters don't know yet. If you're asking as the GM's note-taking self: yes, the Corvid Combine, per that note.  The wiki doesn't record the Combine connection as fact, since it was stated as GM knowledge rather than story — happy to add it if you'd like.
- **Ask: cited times on the line's second** (19/20)
  - cross-session: (Session 2, 0:01:00)

</details>
