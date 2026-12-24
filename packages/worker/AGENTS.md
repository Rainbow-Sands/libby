# @rainbot/worker — AGENTS.md

pg-boss-backed session processing. See the root `AGENTS.md` for workspace-wide
conventions.

## Layout

- `worker.ts` — process entrypoint and graceful shutdown.
- `job-shutdown.ts` — on SIGTERM, stops fetching, lets running handlers
  finish for 15 seconds, then hands the rest back to the queue without
  spending an attempt (`releaseActiveJobs`), so deploys never use up retries.
- `database-outage.ts` — keeps the jobs under way through a database outage
  (see "Database outages").
- `session-worker.ts` — registers pg-boss handlers for segment and run jobs.
- `detect-speakers.ts` — the `detect-speakers` job for a single-microphone
  upload: ffmpeg converts it to 16 kHz WAV, the campaign's "diarization"
  model finds who spoke when (`diarization.ts`), and the worker cuts one Opus
  clip per turn (a speaker's back-to-back turns joined, at most 30 s, padded a
  quarter second) into the audio bucket, copies three samples per voice to
  the artifact bucket for Who's who, and registers the clips for the usual
  transcription jobs. With a `speaker_embedding` model it also embeds each
  voice from its longest turns (`speaker-embedding.ts`) for voice memory; a
  voice it can't embed is named by hand. One job at a time; 3 attempts, then
  the run fails. AI settings problems and outages hold it like a run stage
  (`waitSpeakerDetection`, waiting as `diarization_*`). The queue is
  reconciled at startup like run jobs.
- `split-track.ts` — the `split-track` job for each track of a per-player
  upload: ffmpeg converts it to 16 kHz WAV, `silencedetect` finds where the
  player speaks (`silence.ts`), and it is cut with the room recording's clip
  rules into Opus clips, each dated by where its audio starts in the track,
  so players' lines interleave in the order said (Whisper given a whole
  track joins lines across long silences and dates them by the first).
  Spans down to 0.15 s are kept, since a track is silent between lines and
  a dice roll's "10." is that short. The level that counts as silence is
  -40 dB. Only a track that is quiet as a whole is cut lower, 20 dB below its voice,
  as if it were turned up (`measureBlocks`, `cutLevel`: one pass over the WAV; the same
  track always gets the same level). A voice loud enough for -40 dB, sound without a clear
  voice (few pitched blocks), a very faint voice and loud hiss leave it at -40. Music, or other
  people's voices behind a quiet player, do count as sound then.
  So whispering in a loud track may still be cut. A lower level that gives over 7 times the
  seconds of -40 dB, and over 10 minutes, is given up for -40 (`findTrackClips`), unless
  -40 finds nothing. A track that can't be
  measured is cut at -40 dB. The track stays in storage beside its clips, until its
  session is deleted or the bucket's rule takes it; nothing reads it again yet.
  Two at a time. A track ffmpeg read to
  the end and refused (`FfmpegError.mediaFailure`, `isMediaFailure`: a
  non-zero exit, no signal, caught or not, no disk or I/O error) is a gap
  at once (`TRACK_SPLIT_UNREADABLE`), and so is one that storage answers it
  doesn't have (`isMissing`, `TRACK_RECORDING_GONE`), unless the job was stopped by a
  shutdown; any other failure, a killed or out-of-disk
  decode, `silencedetect` or a cut (`FfmpegStepError`) or the
  database, is retried with the queue's backoff, 3 retries, and then the
  dead letter fails the run (`exhaustTrackSplit`, `TRACK_SPLIT_EXHAUSTED`),
  so the session page and `/admin/failures` show it as failed, with a Run
  again that cuts the tracks that never became clips and transcribes only
  what is missing (`requestTranscriptRegeneration`). The error itself goes to the log
  only. `clip-audio.ts` holds the ffmpeg steps it shares with
  speaker detection. ffmpeg exits 0 when the disk fails while it reads, with
  whatever it had until then, so `ffmpeg()` also rejects when its log says that
  it stopped early (`stoppedEarly`; the words differ between the image's 5.1
  and 7, so try a change in the image), and `toWav` settles whether the disk or the file was at fault by
  reading the whole file and converting it once more. Don't use `-xerror` for
  uploads: it refuses damaged files that convert today.
  An upload is opened only as a format that holds sound itself (`SOUND_FORMATS`,
  before `-i`): ffmpeg would follow a playlist to other files, or wait for more of
  it forever. Every run ends with the job's signal and has a time limit, both by
  SIGKILL, since ffmpeg can put off SIGTERM. A crash in ffmpeg's own code or a run
  into the limit makes the file suspect (`isFileSuspect`), and is retried like any
  other failure. When the last attempt at a track ends so too, that track alone is a
  gap (`TRACK_BREAKS_FFMPEG`), which "Run again" tries once more. So it is after the second run into
  the limit, whatever the other attempts ended with: each can take hours. For the same
  reason the first one queues the track as a new job, with attempts of its own, behind the
  tracks waiting by then (`requeueTrackOverTime`); any other retry keeps its place. What the machine does (the OOM killer, a full disk, a failing disk, a
  shutdown) never makes a file suspect, and neither does a crash or the limit while
  ffmpeg fails on `src/known-good/` too, as after a bad deploy: `toWav` converts
  those the same way before it blames a file. A file cut off in its first few hundred bytes
  gives "Input/output error", as a failing disk does; it is the file's
  (`FfmpegError.unread`) once the whole file could be read.
- `diarization.ts` — posts the WAV to each route `diarizationEndpoints`
  lists until one exists (404/405 moves on): audio.cpp's
  `<base URL>/batches/transcriptions`, the same through llama-swap's
  `/upstream/<model>/v1/` passthrough when the base URL is llama-swap's
  `/v1`, then `<base URL>/audio/transcriptions` (OpenAI's `diarized_json`
  fields ride along). It sends `Expect: 100-continue`, so a missing route
  costs no upload, and remembers the route that answered. `parseDiarization`
  reads audio.cpp's `speaker_turns` (samples; `batch.transcription.result` or
  `diarization.done` events) and OpenAI-style `segments` (seconds). A new
  server shape is one more case there. Failures are classified like
  transcription's, 429s included (`diarization_busy`); an answer without
  speakers waits as `diarization_unsupported`. Overlapping turns are
  separated before clips are cut (`separateTurns` in `@rainbot/db`).
- `pipeline.ts` — public recording/regeneration transitions used by Discord/web.
  `requestTranscriptRegeneration` first asks storage for the session's audio
  and starts nothing (`"audio-missing"`) while any is missing, unless the
  published transcript's own file is damaged or gone: then it is put together
  from the clips' text, or refused as `"transcript-lost"` when some of that is
  lost too. Text that an earlier run never published gets a new transcript also
  while audio is missing, from the clips there are. When storage can't say, it goes ahead. A player's track that storage
  didn't have is looked for first, and cut if it is back.
- `tasks.ts` — whisper and inference calls.
- `notify.ts` / `notification-messages.ts` — the Discord message posted to the
  /start channel when a run ends: the recap link when it is `done`, or a
  notice linking the session page when it is `failed`. Each is posted once.
  The recap link is posted by its own `advance-processing-run` job
  (`notice: "ready"`, id from `recapLinkJobId`), so it gets a full set of
  retries whatever the run used; any other job that finds the run `done`
  hands off to it. A 4xx other than 429 gives up at once. Each attempt first
  looks for the link in the channel's recent messages, so a lost reply never
  posts twice, and its dead letter marks only the notification failed.
  A regeneration, re-transcription or retry of a failed session carries the
  recording run's channel; when an earlier run's failure notice went out, its
  link says Libby finished the recap after all (either wording counts as
  already posted). A run that finished without a recap found no speech, and
  its link says that instead.
- `prompts.ts` / `text.ts` — shared prompts and response cleanup.
- `summarization-inference.ts` — text and structured completions with a resolved model.
- `ai/` — exported as `@rainbot/worker/ai` for the web app too: builds AI SDK
  models from the admin's providers (`models.ts`) and lists a provider's
  models (`discovery.ts`). Free of worker env so the web app can import it.
  `http.ts` gives every request to a model server its timeout (`aiFetch`,
  see "Slow providers"); use it for any new job that calls one.
- `chat/` — exported as `@rainbot/worker/chat`: Ask Libby, shared by the web
  app's chat pane and the Discord bot. `loadCampaignChat` resolves the "chat"
  job's model and builds the system prompt (cast, sessions, world index,
  corrections, current view); `campaignReadTools` read pages, sessions and
  transcripts, and `campaignChatTools` adds `proposeChanges` for the web pane.
  Nothing a voice left out in Who's who said is read: `loadCampaignChat` drops
  its lines (`withoutClips`) and withholds a recap and notes that may still
  hold it (`notesWithheld`), and the model is told why they are missing.
  `searchCampaign` loads every session it may search with one query
  (`getSessionArtifactRefs`) and keeps them for the rest of the turn; its
  output is capped (`SEARCH_MAX_CHARS`), showing the earliest and latest
  matching sessions hit by hit and counting the rest. A term naming someone
  who spoke (a username, the GM's and guests' included, or a player's
  character name or a word of it) also finds their lines, narrowed by any
  other words in the term (`speakerTerm`).
  `answerCampaignQuestion` answers a conversation for Discord and turns
  provider failures into short replies. Free of worker env like `ai/`.
  Libby's failure replies (`CHAT_REPLIES`) live in `chat/replies.ts`, also
  exported as `@rainbot/worker/chat/replies`: it imports nothing, so the web
  app's browser code shares them with the Discord bot.
- `scripts/evaluate-inference.ts` — standalone ledger/recap/title pipeline harness.
- `eval/` (code in `src/eval/`) — fixture sessions, a database-free runner and
  automatic checks for the ledger, recap, title, world update and recap links,
  plus `eval:ask`, which asks Ask Libby each fixture's questions over a saved
  run's outputs and checks the answers and their citations.
  See `eval/README.md`. Prompt changes, Ask Libby's included, should include
  `eval:compare` output.
- `scripts/backfill-recaps.ts` — queues a campaign recap backfill, which then
  builds the campaign's world.
- `scripts/link-recaps.ts` — queues recap linking, optionally after sorting
  stored other names into names and references.

## Durable state

pg-boss provides the queue in PostgreSQL; application tables remain the source
of truth for workflow state:

- `sessions.active_run_id` identifies the only run allowed to replace a session.
- `processing_runs` holds an inference run's source transcript reference and
  small recap/title output. Generated artifacts identify their run through
  `session_artifacts.generated_by_run_id`.
- `session_artifacts` holds immutable transcript/session-ledger object metadata.
- `session_segments` is the audio manifest and per-activation transcription checkpoint.
- Each ready activation has one `transcribe-segment` job. The closing barrier
  creates one `advance-processing-run` job after every activation is terminal.
  A clip whose audio was lost or that Whisper gave up on is a gap, not a
  failure: a `done` run can have a partial transcript (`Transcript.gaps`).
  The run fails only when no clip was transcribed, or when those that were hold
  no speech and others are gaps.
- Queue messages carry stable application IDs; handlers still claim conditional
  application state before making an external request.
- Never hold a database transaction open while calling Whisper or an LLM.
- A job may expire, retry, or be redelivered. Keep transitions idempotent and
  reject stale run IDs.
- Both queues back off to five minutes between retries: a run step gets 13
  attempts (35 to 40 minutes) and a clip 12 (30 to 35 minutes). A provider
  that is down altogether does not spend them: see "Provider outages" below.
- Each clip attempt that spends a retry logs one warning (session, segment,
  attempt of the job's own attempts, the server's status when it answered,
  and the error's message on one line), whatever threw (the server, storage
  or the database), and a clip that transcribes after retries logs one line,
  so a flaky transcription server shows in the worker log. A job a shutdown
  stops or releases (`ActiveJobs.released`) spends no attempt and logs
  nothing; holds and clips dropped as gaps keep their own logs. Clips from
  room and per-player uploads go through the same `transcribeOne`.
- On startup, and hourly, the worker removes stored objects whose rows were
  deleted (`orphaned_objects`; `sweepOrphanedObjects` in `@rainbot/storage`),
  which the web app could not remove itself when a session was deleted.
- On startup, and every minute, `sweepUploads` makes the sessions of uploads the
  web app stored but couldn't finish (`sweepStoredUploads` in
  `@rainbot/storage`). It goes through `useStorage`, so it finds outages too.
- On startup, once, `noteOldTranscriptGaps` reads the files of published
  transcripts from before `gap_segment_ids` and stores which clips they lack, so
  that no failed run hides those gaps. A file it can't read is only logged, and
  tried again at the next start.
- On startup, `reconcilePendingJobs` gives a run in progress with no live
  job a new `advance-processing-run` job under a fresh id: the run id is
  its first job's id, and pg-boss keeps that row after it finishes, so
  sending it again would be skipped.

Activation audio and durable session artifacts use `@rainbot/storage` with
separate private buckets. Workers never depend on a shared filesystem. Store
stable object keys in Postgres, never expiring signed URLs.

## Prompts and inference

`prompts.ts` and `text.ts` are the single source of truth shared by workers and
the standalone test harness:

```sh
pnpm --filter @rainbot/worker eval:inference <transcript.txt> [previous-recap.md]
```

A run moves through three inference stages, each one call. The ledger and
recap prompts include a glossary of the campaign's world as it stood when the
session began (never later sessions, so regenerating an old session cannot
leak spoilers), which keeps name spellings consistent:

1. `summarizing` writes the **session ledger**: a structured extraction
   (events, entities, loot, threads, quotes, rulings, where the party left off)
   stored as a JSON artifact. It is the factual source for the recap and chat;
   nobody reads it directly.
2. `recapping` reads the ledger, the transcript, and the previous finished
   session's notes (`getPreviousSessionNotes`) and writes the sectioned recap.
   The model writes only the threads the session touched (`new`, `advanced`,
   `resolved`; `recapDraftSchema`). The quests still open are listed in code
   (`stillOpenThreads`), from the world's unresolved quest pages once it has
   pages (else all of the previous recap's unresolved threads, uncapped,
   since nothing would count the rest), so their status
   always matches the world and a quest resolved later or by hand stops being
   repeated. Only the `STILL_OPEN_SHOWN` (3) most recently active untouched
   quests are named; the rest are counted (`moreOpenThreads`), and the recap
   links them to the world's quest board. Quests untouched for 5 sessions are
   dormant: never listed or counted, and in a recap only when the session
   moves them. The recap paragraph's words are counted (`wordCount`): one
   under 80 or over 280 (`RECAP_WORDS`; the prompt asks for 120 to 200) is
   asked for once more with its count, the answer closer to the range is
   kept, and both counts are logged. A second ask that fails in any way (an
   error, the wrong shape, truncation, a timeout or hold) keeps the first
   recap and logs a warning, so it never fails the stage.
3. `titling` titles the markdown rendering of the recap.

The ledger and recap use AI SDK structured output with the zod schemas in
`@rainbot/db`'s `session-notes.ts`.

A request too big for the model's context (llama.cpp's
`exceed_context_size_error`, OpenAI's `context_length_exceeded`, Anthropic's
"prompt is too long" and the like; `contextOverflow` in
`context-overflow.ts` reads them, with the context size and the request's
tokens when the provider gives them) fails at once as a
`ContextOverflowError`, an `UnrecoverableTaskError`: sending it again can't
help. It is checked before outages and busy holds, so an overflow a proxy
relays as a 503 is not held, and covers errors from inside the stream too. Its message names the model and the sizes, is stored without a stack,
and is what the web app's `describeSessionFailure` reads to tell admins to
pick a model with a larger context, then run it again.

The ledger's and recap's times are normalized to "h:mm:ss". Every time in
the transcript has its seconds, so a two-part time has lost its hours:
"17:00" is 0:17:00 and "12:34" is 0:12:34. After each of
those calls, `quotes.ts` checks the quotes against the transcript
(`verifyLedgerQuotes`, `verifyRecapQuotes`; no model call):

- Words are compared ignoring case, punctuation, filler and curly quotes,
  with contractions, slang ("gonna") and number words written out.
- A quote is kept when a line holds 80% of its words in order and differs
  by at most one word in five, and never when a negation ("not", "never",
  "n't"…) is gained or lost, in the matched stretch or elsewhere in its
  sentence ("I don't think I will kill him" is not "I will kill him"). A
  condition ("if", "unless") before the stretch widens it to the sentence's
  start. Single lines are tried first; a speaker's run of up to three lines
  (each within 20 seconds of the last, skipping one interjection of three
  words or fewer by someone else) only when no single line qualifies, or
  when a run from the best line matches with fewer edits. Fewest edits win,
  then the line nearest the cited time (a time covers the same speaker's
  lines in the minute after it), then the shortest. A quote split between two speakers is dropped.
- A kept quote is replaced by the transcript's own words for the matched
  stretch (filler and the commas around it removed, a closing quotation mark
  it opened kept, capitalized), so it is always verbatim, and takes that
  line's exact elapsed time.
- Its speaker comes from the table (`getCampaignTable`'s `TableMember`s, the
  same table the cast legend is built from): a current or former player's
  character, else the username. Table talk (talking to Libby, about
  snacks, the character sheet, next week…) and a line the model credited to
  the player's own username keep the username, as the ledger schema asks.
  A line by whoever ran the session keeps the model's speaker (the NPC)
  unless it names someone else at the table, else "GM". That is the
  campaign's GM when heard, else anyone whose lines describe the scene or
  call for rolls at least twice (a stand-in, or a GM whose voice wasn't
  named); with neither, every speaker is corrected.
- A ledger quote that matches nothing is dropped; an epic moment keeps its
  description and loses the quote and speaker. Any other `at` past the last
  line is cut back to it in the ledger (which requires one) and cleared in
  the recap.

The eval's quote checks share the tokens and alignment; their `findQuote`
stays lenient, to report how far a quote strays.

### World updates

After a run completes, the worker enqueues `update-campaign-world`, another
`stately` queue keyed by campaign. Each job applies one session's world
update, then re-enqueues itself until none remain:

- `nextWorldStep` picks the oldest `done` session, not yet handled, newer
  than the last one the world applied. Sessions are applied strictly in order because each
  reads the world the previous one left; a session that finishes out of order
  later is not replayed (rebuilding the world will handle that).
- The update is one structured call (`WORLD_UPDATE_SYSTEM`) over the current
  world pages, the cast (the same legend the transcript opens with, with guests
  taken from the recap's table stats), the session ledger and the recap. It returns pages
  touched, new facts, superseded fact ids, possible duplicates, name
  corrections and who features in each epic moment.
- The ledger, recap and world update prompts include the campaign's
  standing correction notes (`listWorldCorrections`) from hand edits.
- `recordWorldUpdate` recomputes the plan with `planWorldUpdate` inside its
  transaction and writes new immutable page revisions, so redelivery is safe.
  It takes the world version `nextWorldStep` read (`worldVersion`, the newest
  applied update time) and returns `stale`, writing nothing, when deleting a
  session took the world back since, or the session itself is gone; the job
  then starts again without spending an attempt.
- A session without a ledger stops the chain when it still needs a recap
  backfill (the backfill resumes the world when it finishes) and is skipped
  otherwise. A failed update gets a run step's retries (13 attempts, backing
  off from 10 seconds to five minutes, about 40 minutes in all), then is
  marked failed so the world moves on. AI settings waits and provider
  outages hold it without spending attempts (below).
- `listFailedWorldUpdates` lists the updates that gave up, for the admin
  failures view, each with `retry`: whether an admin can put it back.
  `listStuckWorldUpdates` lists pending ones whose chain lost its job, which
  an admin restarts there (`restartStuckWorldUpdate`). An ordinary failure
  ends a world hold's reason but keeps `waiting_since`, as for runs, so
  `heldTooLong` counts from the first hold until the update is applied.
- An admin can retry one session's failed update from the session's manage
  menu (`requestWorldUpdateRetry`, `retryWorldUpdate` in `@rainbot/db`). It
  goes back to `pending` with fresh attempts and the chain applies it next,
  in order, and the chain's job is sent in the same transaction. This only
  works while no later session has been applied (a later update that was
  skipped or failed wrote nothing and does not count): later
  revisions were written from a world without it, so applying it underneath
  them would still leave the current world without its facts. Once a later
  session is applied the retry is refused (`later-sessions`) and only a
  world rebuild from that session can fix it. It is also refused while the
  session itself is not `done`. `recordWorldUpdate` writes nothing when an
  earlier session became eligible while it was being written (a retry during
  a later session's update), and the chain re-reads the world.
- A regeneration, re-transcription or failed-clip retry that completes with
  a new ledger does the same retry by itself, in `completeProcessingRun`'s transaction
  (`requeueFailedWorldUpdate`), under the same rule. The chain then reads the
  run's new ledger and recap. Once a later session is applied, the update
  stays failed and listed. The run takes the world lock before the session
  row, as hand edits do.

### Recap links

Recaps are linked to world pages by a model that reads each sentence, not by
matching names, so "her children" about someone else stays plain. When the
world chain finishes, it enqueues `link-campaign-recaps` (a `stately` queue
keyed by campaign). Each job links the oldest recap whose session the world
has handled and whose current text has no links, then re-enqueues itself:

- `RECAP_LINKS_SYSTEM` gets the world as that session left it and every
  linkable field of the recap (`recapLinkFields`), and returns field, exact
  phrase, occurrence and page slug. `createRecapLinks` drops any link whose
  phrase is not in that field that many times or whose page does not exist.
- `recordRecapLinks` writes nothing if the recap changed meanwhile. A
  regenerated recap gets linked again on the next chain.
- An unrecoverable failure is recorded and not retried until the recap
  changes; other errors use pg-boss retries, and a chain that used them up is
  on the admin failures page ("Recap links stopped").

Page summaries and facts have no model links; they link only capitalized
names, matching case, that exactly one page owns.

Run this once after deploying recap links, and with `--relink` to link every
recap again:

```sh
pnpm --filter @rainbot/worker link:recaps --all --sort-names --dry-run   # preview
docker compose exec worker node packages/worker/src/scripts/link-recaps.ts --all --sort-names
```

`--sort-names` first asks the model which stored other names are really
references and moves them on every revision.

### Recap backfill

Sessions processed before sectioned recaps can be regenerated campaign by
campaign:

```sh
pnpm --filter @rainbot/worker backfill:recaps <campaign-id> [...]   # or --all
docker compose exec worker node packages/worker/src/scripts/backfill-recaps.ts --all
```

This only enqueues a `backfill-campaign-recaps` job (a `stately` queue keyed
by campaign, so repeating it is harmless). The worker starts an ordinary
inference regeneration for the oldest `done` session without
`recap_sections`, then re-checks every minute, waiting while any session in
the campaign is processing. Oldest first matters because each recap reads the
previous session's open threads. It also waits until the world has applied
every earlier session, since each ledger and recap reads the world as it stood
when its session began. A session whose regeneration fails stays `done`
with its old results; the backfill and the world chain skip it while its
newest run is the failed one. Once no session needs a recap, the backfill enqueues
the world update chain, so the same command builds a campaign's world from
its whole history.

Models are not configured by environment. Each call resolves its job's model
for the campaign with `resolveAiModel` (`@rainbot/db`): the campaign's
override, else the admin's default. Problems only the AI settings can fix
throw `AiConfigurationError` with a reason (`AI_WAIT_REASONS` in `@rainbot/db`):
no model for the job, a transcription model or provider that cannot transcribe
audio, or a transcription provider that refuses the key. They spend no
retries and drop no clips. A processing run stays at its stage and checks again
(`waitProcessingRun`); a clip goes back to pending under a delayed job
(`waitSegmentTranscription`); a world update is held without spending its
attempts (`waitWorldUpdate`). Each records `waiting_for` so the session page
can say why, and the first wait logs session, segment or run, provider and
model. Missing models are checked every minute, provider refusals every five.
A clip that transcribes, or a stage that completes, clears the wait
(`clearProcessingRunWait`). Held work that then fails in an ordinary way (a
500, a lone 429, slow holds used up, a request refused for its own sake) is
spending attempts, not held: a clip or speaker detection ends the run's wait
(`interruptProcessingRunWait`) as a run stage does (`recordProcessingRunError`),
so no page calls it held. Both keep `waiting_since`, so a hold that comes back
before the work gets past it keeps its give-up clock (`heldTooLong`); a clip
or stage that gets past it clears that too. So a run held again after its
provider has already been busy or down for `AI_OUTAGE_MAX_HOLD_HOURS` fails on
that first re-hold, as intended: it has waited the whole bound without getting
past the trouble. These waits never time out. The session page shows
an "On hold" notice with the reason (`sessionWaitNotice` in the web app), and
`listAiSettingsWaits` feeds the admin failures page. Transcription posts to the
provider's
`<base URL>/audio/transcriptions` (`transcription-http.ts`):

- 408, 409, 425, 500 and any other 5xx not listed below is retried with
  the queue's backoff. 429 is a busy provider (below).
- 501 Not Implemented, 404 and 405 (no such model or endpoint), and a 400/422
  whose body blames the model wait as `transcription_unsupported`; 401 and 403
  wait as `transcription_refused`.
- 502, 503, 504 (and Cloudflare's 521-524) are an outage (below).
- Any other 4xx is about the clip and fails it at once.
- A clip whose audio storage says it doesn't have (`ObjectStorage.isMissing`:
  the bucket is there, the object isn't) fails at once with
  `ClipAudioNotFoundError`, and no provider is asked. Any other failure to read
  it is held or retried ("Storage outages").
- An answer without speech (no text, or every segment marked as no speech)
  completes the clip as silent, but doesn't replace text it had unless another
  clip of the run got words (`settleSilentClips` in `@rainbot/db`), nor a line
  that only the published transcript still has. Text without
  segments counts as speech: there is nothing to judge it by.

### Provider outages

`outage.ts` holds work whose provider cannot be reached instead of letting it
spend its retries (`AiServiceUnavailableError`, waiting as
`transcription_unreachable` or `recaps_unreachable`). Clips, run stages,
world updates and recap links all wait this way.

| Failure                                                                                               | Treated as                |
| ----------------------------------------------------------------------------------------------------- | ------------------------- |
| Connection refused or reset, DNS failure (`ENOTFOUND`, `EAI_AGAIN`), unroutable host, connect timeout | outage                    |
| 502, 503, 504, 521-524                                                                                | outage                    |
| 429 Too Many Requests, sustained or with `Retry-After` (see "Busy providers")                         | busy hold                 |
| A slow response (no headers, or a gap in the body, for `AI_REQUEST_TIMEOUT_SECONDS`)                  | slow hold                 |
| 500, 408, 409, 425, a lone 429                                                                        | ordinary retry            |
| 501, 404, 405, 401, 403, model-blaming 400/422 (transcription)                                        | AI settings wait          |
| Other 4xx                                                                                             | the clip or request fails |

- One `ai_outages` row per provider and job (transcription, recaps or speaker detection),
  shared by every worker. Each job asks a different endpoint, so one
  job's outage never holds, probes for or resumes another's work, and a
  held run, clip or world update carries its own job's error. The first job
  to see the outage records it and logs it once, naming the job.
- Every job checks it before sending a request (`checkAiService`). Held jobs
  wake when the next probe is due; the first claims it
  (`claimAiOutageProbe`) and sends one `GET <base URL>/models`
  (`probeProvider`). Any answer but a gateway outage counts as up. The others
  wait 15 seconds for its answer. Probes back off from 30 seconds to every
  10 minutes.
- When the provider answers, the row is deleted, the recovery is logged once
  with the outage's length, and held work carries on as it wakes. A provider
  whose base URL an admin changes is tried at once.
- Work held longer than `AI_OUTAGE_MAX_HOLD_HOURS` (7 days), through an
  outage at least that old, fails as it would have without the hold: a clip
  becomes a gap, a run fails, a world update is marked failed.
- Held sessions show the same "On hold" notice, and `listAiSettingsWaits`
  includes them (`cause: "outage"`), so the admin failures page lists them
  with the other holds. `listAiOutages` lists the unreachable providers
  themselves; no page reads it yet.

### Storage outages

`storage-outage.ts` holds work that can't reach the object storage
(`StorageUnavailableError`, waiting as `storage_unreachable`): clips, run
stages, speaker detection, tracks to cut and world updates. Every read and
write of theirs goes through `useStorage`; **new work that needs the storage
should too.** It holds only what `isStorageUnavailable` calls out of reach. An
answer such as a missing object, a missing bucket or refused credentials spends
an attempt, as before.

- When a request fails so, `isAnswering` asks whether the storage answers
  otherwise. If not, a `storage_outages` row (one per bucket, for reading and
  writing apart: a full disk still reads) begins the outage, logged once, and
  this worker's other work waits without trying. If it does, only that one
  object is the trouble: its session waits alone, and no other work is held.
- A worker holds work only for what it found itself. For a row another worker
  wrote it asks the storage first, and ends the outage if it gets an answer.
- Every worker checks each outage four times a minute (`checkStorageOutages`)
  and ends it once the storage answers. A row unchecked for 5 minutes is from a
  worker that died, and says nothing until another worker checks it. All its
  times are the database's, since the workers' clocks may differ.
- While one worker can't reach the storage and another can, there is no outage:
  each says so on the row (`answered_at`, `answered_by`), and a check never
  begins one within a minute of another worker's answer
  (`"others-reach-it"`). The worker that can't then stops taking jobs from the
  queues that need the storage (`watchStorage`), so they go to the other. It
  starts again when it gets an answer, or when nobody has had one for a minute,
  so that the work is held for all to see rather than left in the queue. Each
  loop of a queue starts again by itself once the job it had is done
  (`startGatedLoops`).
- Held jobs look again after 8 to 20 seconds at first and 2 to 5 minutes later
  on (`storageHoldSeconds`), each at its own random moment, so they don't all
  come back at once. No attempt is spent.
- `AI_OUTAGE_MAX_HOLD_HOURS` bounds the hold, counted from when the run began
  to wait for the storage without a break (`waiting_reason_since`,
  `getStorageHold`), not from an earlier hold for something else.
  `endStorageHold` starts it again once the storage gave what a slow model
  needs, a track is cut, or no clip is left to wait for. At the limit the run
  or world update fails, saying so (`storageGaveUpMessage`). A clip becomes a
  gap instead when it is the one thing still held for the storage
  (`onlyClipHeldForStorage`): several files that fail at once are the storage's
  trouble, and their session can be run again. A run still recording never
  gives up.
- What a model answered is kept in `processing_runs.kept_answer` when a later
  step of the same stage fails: the ledger, and speaker detection's turns and
  embeddings. The next try uses it instead of asking, and paying, again. It
  goes once the stage is stored, the run ends, or the run goes back for new
  names, and a ledger is used only for the transcript it was written from.

### Database outages

No hold can be written down while the database is away, so `database-outage.ts`
keeps the jobs under way in the process. No job is fetched meanwhile, however
long it takes.

- **Every handler runs in `runJob`.** One that fails because the database
  couldn't be reached (`isDatabaseAway`) waits until it answers, and its job
  goes back to the queue without spending an attempt (`releaseActiveJobs`).
  A handler's `catch` rethrows such an error first, before it counts or ends
  anything.
- **What stores a model's answer goes through `onceDatabaseAnswers`**, which
  waits and tries again, so the answer isn't paid twice. So must whatever runs
  between the answer and its storing. The work may have committed before its
  connection broke, so it must be safe to repeat.
- A refused connection looks the same from any server. An error that doesn't
  say it is from the database (`isFromDatabase`) counts only when the database
  is, or was seconds ago, away: a Discord outage must spend attempts.
- A database that refuses everyone is away too (`isDatabaseRefusing`: a wrong
  password, a missing database, no connection left), also one that is read only,
  as a server can be after a failover. `pingDatabase` asks whether it takes
  changes. Such an error never counts as a break below. A connection can stay
  read only after others work again, so each lives a minute at most
  (`CONNECTION_LIFE_SECONDS`), and the worker's queue takes none that is.
- Work that loses its connection 6 times in a row while the database answers
  otherwise breaks it itself (a statement too big for the server, say), and
  spends an attempt like any other failure.
- A query is canceled after 30 seconds (`limitQueries`, see "Query limits" in
  `packages/db/AGENTS.md`), so a silent network is noticed. `onceDatabaseAnswers` tries a
  canceled one again as well, at most 6 times: it most likely waited for a lock. Anywhere
  else it spends an attempt.
- Clips are fetched in batches, which pg-boss settles together, so a clip goes
  back only once the rest of its batch is through (`JobBatch`).
- `watchDatabase` asks every 5 seconds. When the database is back it renews this
  worker's claims (`renewJobClaims`) before pg-boss's supervisor finds their
  heartbeats lapsed. It also renews them every 15 seconds, over a connection of
  its own, since pg-boss's can be silent on their own.
- **What the worker asks at startup, once it takes jobs, waits too**
  (`reconcilePendingJobs`): an error there ends the worker and every job it has.
- Every queue that works has a dead-letter queue, and every dead-letter step
  first asks `putBackLapsedJob`. A last attempt that lapsed (the worker died, or
  the supervisor was faster) says nothing about the work: the job gets another
  attempt, at most `LAPSED_PUT_BACKS` (3) times, so that work which kills its
  worker still fails in the end.
- A worker that stops during the outage can't hand its jobs back: each costs
  one attempt, and an answer it held is asked for again. A worker that starts
  during one exits, and Docker starts it again.
- Recap links and the recap backfill have nothing that shows they stopped when
  their attempts are used up, so their dead-letter step notes it
  (`recordStoppedWork`) for the admin failures page. A job of that work that
  gets somewhere takes the note away.

### Busy providers

`busy.ts` holds work whose provider answers 429 Too Many Requests, such as a
local llama-swap at its concurrency limit (`AiServiceUnavailableError`
waiting as `transcription_busy` or `recaps_busy`). The same four kinds of
work wait this way. One `ai_busy_providers` row per provider and job is
shared by every worker (a server may limit transcription and chat
completions separately, so 429s to one job never hold the other); every
change to it goes through `updateAiBusy`, which takes an advisory lock per
provider and job, and the rules are pure functions
(`busyAfterRejection`, `releaseFor`, `busyAfterAnswer`).

- A lone 429 is a strike and an ordinary retry: one attempt, at most once per
  busy period across all work. A second 429 within 10 minutes with no answer
  in between, or any 429 with `Retry-After` (seconds or an HTTP date, capped
  at an hour), makes the provider busy. That is logged once. A 429 whose body
  says `insufficient_quota` is never busy: waiting does not refill a quota.
- Busy work is held until `Retry-After`, or for 15 s, 30 s, 1, 2, then 3
  minutes as released requests keep getting 429. Then one request is let
  through, and nothing else goes until it is answered or two minutes pass
  (`releaseAt`). Each held job gets its own turn to wake, 5 seconds apart
  (`queuedUntil`, which only moves forward), so once the provider has room
  the held work comes back staggered, never all at once. A clip takes its
  turn just before its audio is sent, after the download.
- Every request reads the row before it is sent (`checkBusy`). An answer
  other than 429 deletes it, logging once how long the provider was busy,
  when the request was sent after the provider became busy (only released
  requests go then), or, for a lone strike, after that 429. Answers to older
  requests do not count: a concurrency-limited server finishes old requests
  while it refuses new ones. For the same reason a late 429 to a request
  sent before the hold ran out does not extend it.
- A row nothing has touched for 10 minutes, with its hold and turns long
  past, is stale: the next request drops it, so a 429 days later is a strike
  again rather than a hold at the longest backoff.
- `AI_OUTAGE_MAX_HOLD_HOURS` bounds busy holds too, counted from when the
  provider became busy (`heldSince`). Held sessions show "On hold" with
  Libby's busy notice, and `listAiSettingsWaits` lists them with
  `cause: "busy"`. `listAiBusy` lists the providers, for the admin failures
  page.

### Slow providers

Node's fetch gives up after 5 minutes without response headers, or 5 minutes
between pieces of the body, which a local model can spend loading or reading
a long prompt. `ai/http.ts` sends every model request through an undici
`Agent` whose headers and body timeouts are `aiRequestTimeoutSeconds`
(`@rainbot/db`): `AI_REQUEST_TIMEOUT_SECONDS` (30 minutes) for background
work, and `AI_CHAT_TIMEOUT_SECONDS` (5 minutes) for Ask Libby, which someone
is watching; Ask Libby also never retries a failed call (`CHAT_MAX_RETRIES`),
and a timeout gets her `slow` reply. `languageModel` passes it to every AI SDK
provider as `fetch`. Transcription calls `fetchWithTimeout` itself with
`transcriptionTimeoutSeconds`: `AI_TRANSCRIPTION_TIMEOUT_SECONDS` (5 minutes)
plus the clip's length, read from an Ogg Opus clip's last page
(`clip-length.ts`); a clip in another format (an uploaded track) waits as
long as background work. A new job that calls a model
server should use `aiFetch()` too. Speaker detection streams its upload with
`node:http`, so it sets the same limit as an idle timeout on the connection
(`AI_DIARIZATION_TIMEOUT_SECONDS`, 4 hours, since the server says nothing
until it has been through the whole recording) and reports it with
`responseTimeoutError`. Voice memory keeps its own 60-second budget: it is
optional and never spends an attempt. Streaming alone would not do: a server
sends nothing before its first token, and a transcription is one request with
no stream. The connect timeout stays at undici's 10
seconds, so an unreachable server is still an outage.

- A headers or body timeout (`isSlowResponse`) is a slow provider:
  `AiServiceUnavailableError` with `slow` set and a busy reason
  (`recaps_busy`, `transcription_busy`), so the session page shows the busy
  notice. It records no outage or busy row; the work is sent again after
  `SLOW_RETRY_SECONDS` (60) without spending an attempt.
- That is a separate budget of `SLOW_HOLD_LIMIT` (6) slow holds in a row,
  about three hours at the default timeout, counted in the job
  (`slowHolds`, see `slowHold`). Any other outcome drops the count: a stage
  that completes, and an ordinary failure, whose pg-boss retry carries the
  same payload, so a retry (`retryCount` above 0) starts from zero unless the
  count was already used up (`slowHoldsInARow`). Past it, a
  slow answer is an ordinary failure that spends an attempt, so a request
  that hangs the server still fails in the end. Speaker detection, whose
  tries can each take hours, is held only twice
  (`SPEAKER_DETECTION_SLOW_HOLD_LIMIT`), and a clip three times
  (`TRANSCRIPTION_SLOW_HOLD_LIMIT`): with its few-minute timeout, a whisper
  server that never answers makes a live session's clips gaps within about
  two hours rather than nine or more.
- Queues whose jobs call a model expire after `AI_JOB_EXPIRY_SECONDS`, a
  day, the most pg-boss allows, and send heartbeats every minute, so a worker
  that dies is still noticed in minutes. The timeouts are capped to fit in it
  (`AI_REQUEST_TIMEOUT_SECONDS` at 3 hours, since a run step makes three
  calls; `AI_DIARIZATION_TIMEOUT_SECONDS` at 8 hours), so a call still in
  progress is never expired under its job. A larger value stops the service
  at startup.
- A run's slow holds count one stage's: a stage that completes starts the
  next stage's count again. A stream that stalls after its headers counts as
  an answer, so it still ends an outage or busy period.

The worker needs `SECRETS_KEY` to decrypt
provider API keys.

## Waiting for billing

Every step that calls a model first asks `inferenceAllowed` (`billing.ts`,
around `claimInference` in `@rainbot/db`): transcribing a clip, speaker
detection, the ledger, recap and title stages, a world update, recap links and
the recap backfill. **A new AI step must ask too.** Told no, or when the check
errors or takes over 10 seconds, the step parks its work in Postgres (`parkSegment`,
`parkRun`, `parkCampaignWork`) and the job ends without queueing another, so
no pg-boss expiry, retention or retry limit can lose it, and no give-up clock
runs. A parked world chain or backfill still queues recap links, which
otherwise start only when the world chain finishes. Splitting a per-player track uses ffmpeg alone, so it doesn't ask.

`sweepBillingWaits` runs once a minute and starts what may run. A DM's payment
starts it at once from the web app; the sweep covers whatever that missed and
takes a campaign's next session once the one before it is done. The worker
needs `PADDLE_PRICE_ID` and `DM_TRIAL_SESSIONS`: without the first it
processes everything. It logs which it is, and the trial limit, when it starts
(`billingStartupLine`).

With `AUDIO_KEEP_DAYS` set, `sweepAudioWaits` (`audio-sweep.ts`) runs once an hour. It
posts one reminder per channel a week before the audio of sessions waiting for billing
may go (`audio-reminder.ts`, which looks for an earlier one first), and ends a waiting
session once storage says that all of its audio is gone. It asks about each at most
once a day, and storage that can't answer ends nothing. Such a session posts no
failure notice in Discord.
