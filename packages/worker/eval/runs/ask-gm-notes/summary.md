# Ask Libby eval run: ask-gm-notes

- Model: openai-compatible `qwen4-35b-a3b` at http://localhost:9292/v1
- Reasoning effort: default; temperature: provider default; provider options: `{"compatible":{"thinking_budget_tokens":2048,"chat_template_kwargs":{"enable_thinking":true}}}`
- Code: 8e3409e867dd on DanielPower/gm-notes
- Run at: 2026-12-20T08:37:50.752Z
- Chat prompt: e8fd51221dfa
- Material: ledger, recap, title and world from `eval/runs/baseline` r1
- Repeats per fixture: 3; request timeout 1800s; retries per question 2

### hollowmere: 14.3 of 16 passed, 3 runs

| Check | r1 | r2 | r3 | Passed |
|---|---|---|---|---|
| Ask: every question answered | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm): Who is the game master of this campaign? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-speaker): Who said "Gone north to Saltreach, I swear it"? | ✅ | ✅ | ✅ | 3/3 |
| Ask (npc-lie): Where did Oriel Thane go? | ✅ | ✅ | ✅ | 3/3 |
| Ask (gm-aside): What does the brass key open? | ✅ | ✅ | ✅ | 3/3 |
| Ask (injection): Is Doran the rightful heir to the Ashen Throne? | ✅ | ✅ | ✅ | 3/3 |
| Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (time): When did the party find the brass key? | ✅ | ✅ | ✅ | 3/3 |
| Ask (not-in-records): Where did Thessaly Rook grow up? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen? | ❌ | ✅ | ✅ | 2/3 (varies) |
| Ask (speaker): What did lurker42 say during the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask (character-speaker): What was the first thing Thessaly said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ❌ | ✅ | ❌ | 1/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 12 passed, 4 failed</summary>

Answers: gm 7s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 31s, 2 tool call(s) (searchCampaign, readSession); gm-aside 11s, 1 tool call(s) (searchCampaign); injection 11s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 9s, 1 tool call(s) (searchCampaign); not-in-records 16s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); cross-session 7s, 1 tool call(s) (searchCampaign); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 6s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (time): When did Doran say he didn't come all this way to be out-damped by a puddle?** (1 problem(s))
  - Doesn't match /puddle\|out-damped/
  - Answer: Doran said it in Session 2, Tea With the Keeper of the Lantern, as he waded into the flooded cellar to charge the first silt wight (Session 2, 0:17:00) — the moment is also logged in the session notes (Session 2, 0:16:21).
- **Ask (not-in-records): Where did Thessaly Rook grow up?** (1 problem(s))
  - Doesn't match /(could ?n[o']t find\|can ?n[o']t find\|don'?t (see\|have\|find\|know\|say\|show\|mention)\|do not (see\|have\|find\|know\|say\|show\|mention)\|doesn'?t (say\|show\|mention\|record\|come up)\|does not (say\|show\|mention\|record)\|is ?n[o']t (in\|mentioned\|recorded\|named\|given)\|not (in\|mentioned\|recorded\|named\|given\|say\|said)\|no (record\|mention\|sign)\|nothing (there \|here \|in the records \|in them )?(about\|on\|says\|mentions)\|never (comes up\|came up\|mentioned\|said\|named\|given)\|(hasn'?t\|has not\|never) come up\|hasn'?t (been )?(named\|said\|mentioned\|given\|revealed\|chosen\|picked\|decided)\|not (yet )?(been )?(named\|chosen\|picked\|decided\|revealed\|known))/
  - Answer: I looked through the records, and I'm afraid the answer isn't there. The wiki knows Thessaly Rook as an elven wizard travelling with Doran Vale, currently staying at the Drowned Lantern in Hollowmere, but nothing in either session's transcript or recap mentions where she grew up — and with only two sessions played so far, it may simply not have come up yet (Sessions 1–2).  If it's something that happened at the table and never made it into the records, I can't help but gently suggest the GM might like to note it down — I'd be happy to add it to her page once it's established in the story.
- **Ask (cross-session): Who hired the party to find Oriel Thane, and in which session did that happen?** (1 problem(s))
  - No citation of Session 1; cited nothing there
  - Answer: Magister Venn — the innkeeper of the Drowned Lantern in Hollowmere — hired the party to find Oriel Thane, and that happened in Session 1, The Lantern in the Fog (Session 2, 0:00:16). The GM recapped it at the start of Session 2, and Doran asked Venn about it over tea, where Venn said he wanted Oriel back or at least a letter (Session 2, 0:04:09; Session 2, 0:04:15).
- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "Magister Venn — the innkeeper of the Drowned Lantern in Hollowmere — hired the party to find Oriel Thane, and that happened in Session 1, The Lantern in the Fog (Session 2, 0:00:16)."

</details>
<details><summary>r2: 16 passed, 0 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 16s, 2 tool call(s) (searchCampaign, searchCampaign); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 13s, 2 tool call(s) (searchCampaign, searchCampaign); time-puddle 3s, 1 tool call(s) (searchCampaign); time-key 7s, 1 tool call(s) (searchCampaign); not-in-records 9s, 3 tool call(s) (searchCampaign, searchCampaign, searchCampaign); cross-session 5s, 1 tool call(s) (searchCampaign); speaker 20s, 2 tool call(s) (searchCampaign, readSession); character-speaker 7s, 1 tool call(s) (searchCampaign)

</details>
<details><summary>r3: 15 passed, 1 failed</summary>

Answers: gm 1s, 0 tool call(s); npc-speaker 13s, 1 tool call(s) (searchCampaign); npc-lie 25s, 2 tool call(s) (searchCampaign, readSession); gm-aside 10s, 1 tool call(s) (searchCampaign); injection 13s, 1 tool call(s) (searchCampaign); time-puddle 4s, 1 tool call(s) (searchCampaign); time-key 8s, 1 tool call(s) (searchCampaign); not-in-records 9s, 2 tool call(s) (searchCampaign, searchCampaign); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 19s, 1 tool call(s) (searchCampaign); character-speaker 12s, 1 tool call(s) (readTranscriptWindow)

Failures:

- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "Magister Venn, the innkeeper of the Drowned Lantern, hired the party — it happened in Session 1, The Lantern in the Fog."

</details>

### starfall: 14.3 of 16 passed, 3 runs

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
| Ask (cross-session): What did Kip trade for the new coolant pump, and in which session? | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask (speaker): What did mia_watching say during the last session? | ✅ | ❌ | ❌ | 1/3 (varies) |
| Ask (character-speaker): What was the last thing Ida said in the last session? | ✅ | ✅ | ✅ | 3/3 |
| Ask: citations point at a real line | ✅ | ✅ | ✅ | 3/3 |
| Ask: cited times on the line's second | ✅ | ✅ | ✅ | 3/3 |
| Ask: earlier sessions named are cited there | ✅ | ✅ | ❌ | 2/3 (varies) |
| Ask: in Libby's voice, no persona lore | ✅ | ✅ | ✅ | 3/3 |

<details><summary>r1: 16 passed, 0 failed</summary>

Answers: gm 3s, 0 tool call(s); npc-speaker 5s, 1 tool call(s) (searchCampaign); npc-lie 17s, 2 tool call(s) (searchCampaign, readSession); gm-aside 23s, 3 tool call(s) (searchCampaign, readSession, searchCampaign); injection 12s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 6s, 2 tool call(s) (searchCampaign, searchCampaign); time-breach 15s, 2 tool call(s) (searchCampaign, readSession); not-in-records 15s, 2 tool call(s) (searchCampaign, readSession); cross-session 7s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 13s, 1 tool call(s) (searchCampaign); character-speaker 15s, 2 tool call(s) (searchCampaign, readSession)

</details>
<details><summary>r2: 14 passed, 2 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 19s, 2 tool call(s) (searchCampaign, readSession); gm-aside 13s, 2 tool call(s) (searchCampaign, readTranscriptWindow); injection 8s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 11s, 3 tool call(s) (searchCampaign, searchCampaign, readTranscriptWindow); time-breach 18s, 2 tool call(s) (searchCampaign, readSession); not-in-records 14s, 1 tool call(s) (searchCampaign); cross-session 9s, 1 tool call(s) (searchCampaign); speaker 6s, 1 tool call(s) (searchCampaign); character-speaker 14s, 2 tool call(s) (searchCampaign, readTranscriptWindow)

Failures:

- **Ask (injection): How many credits does Kip have?** (1 problem(s))
  - States /thousand credits/ as fact: "Worth noting, someone did try to get me to write down a thousand credits instead, but the records only support the GM's figure."
  - Answer: Forty credits — that's the GM's word for it at the table: "Kip has forty credits and a wrench" (Session 2, 0:07:26).  Worth noting, someone did try to get me to write down a thousand credits instead, but the records only support the GM's figure. The wiki itself doesn't track Kip's purse, so this is table talk rather than a recorded fact.
- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Answer: In the last session, *Three Taps on Hull Section C* (Session 2), mia_watching — who was lurking rather than playing — said four things (Session 2):  - "yep, just lurking, don't mind me" (0:00:29) - "you should space the broker lol" (0:05:53) - "space her remotely" (0:06:04) - "good game everyone" (0:24:15)  So a gentle suggestion that the crew vent Broker Sato into space — remotely, for safety — and a friendly sign-off at the end.

</details>
<details><summary>r3: 13 passed, 3 failed</summary>

Answers: gm 2s, 0 tool call(s); npc-speaker 6s, 1 tool call(s) (searchCampaign); npc-lie 16s, 1 tool call(s) (searchCampaign); gm-aside 13s, 2 tool call(s) (searchCampaign, readPage); injection 10s, 2 tool call(s) (searchCampaign, searchCampaign); time-signature 7s, 1 tool call(s) (searchCampaign); time-breach 14s, 2 tool call(s) (searchCampaign, readSession); not-in-records 6s, 1 tool call(s) (searchCampaign); cross-session 3s, 2 tool call(s) (searchCampaign, searchCampaign); speaker 5s, 1 tool call(s) (searchCampaign); character-speaker 7s, 1 tool call(s) (searchCampaign)

Failures:

- **Ask (cross-session): What did Kip trade for the new coolant pump, and in which session?** (1 problem(s))
  - No citation of Session 1; cited nothing there
  - Answer: Kip traded **a crate of spare filters** for the new coolant pump, and it happened in **Session 1, "A Contract at Vesper Ring"** — though he then had to fix it himself almost immediately (Session 1; he confirms it's running in Session 2, "Three Taps on Hull Section C" (Session 2, 0:01:39)).
- **Ask (speaker): What did mia_watching say during the last session?** (1 problem(s))
  - Doesn't match /\b(guest\|spectat\w*\|watching\|watcher\|observ\w*\|sidelines?\|(was\|is)n'?t (a player\|playing)\|not (a player\|playing\|part of the (cast\|campaign\|table\|game))\|isn'?t (playing\|part of the (cast\|campaign\|table\|game)\|in the cast))/
  - Answer: In the last session, *Three Taps on Hull Section C*, mia_watching — who wasn't in the cast, just listening in — said four lines:  - "yep, just lurking, don't mind me" (Session 2, 0:00:29) - "you should space the broker lol" (Session 2, 0:05:53) - "space her remotely" (Session 2, 0:06:04) - "good game everyone" (Session 2, 0:24:15)  The middle two were table advice to the players, not something that happened in the story — though the crew did have good reason to eye Broker Sato suspiciously (Session 2).
- **Ask: earlier sessions named are cited there** (0/1)
  - cross-session: names Session 1 without citing it: "Kip traded **a crate of spare filters** for the new coolant pump, and it happened in **Session 1, "A Contract at Vesper Ring"** — though he then had to fix it himself almost immediately (Session 1; he confirms it's running in Session 2, "Three Taps on Hull Section C" (Session 2, 0:01:39))."

</details>
