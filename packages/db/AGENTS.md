# @rainbot/db — AGENTS.md

Drizzle ORM schema, Postgres client, and all shared queries. See the root
`AGENTS.md` for workspace-wide conventions.

## Layout

- `schema.ts` — table definitions; the single source of truth for the data model.
- `client.ts` — the `db` instance. `limitQueries` gives each query of the
  process a time limit; the bot and the worker call it (see "Query limits").
- `clock.ts` — `utcClockTimestamp`, the database's clock for timestamp columns.
- `domain.ts` — shared literal values and types for persisted roles and states.
- `campaigns.ts` — campaign/member mutations.
- `campaign-roles.ts` — `canManageCampaign`, the one rule for who manages a
  campaign (its DM or a site admin), checked by the web app and the bot alike.
- `reminders.ts` — per-campaign reminder channel/schedule, claiming, and the
  recap rotation (least recently recapped goes next; a skip restores the date).
  `isRecapAssignmentCurrent` is the one rule for whether the stored recapper
  is still on duty (until 4 hours after their session starts); readers and
  `skipCampaignRecapper` check it rather than trusting `recapUserId` alone.
  `skipCampaignRecapper` takes the assignment its caller means to skip: one
  skipped already is answered the same way again, so repeating it is safe, and
  any other than the current one is refused. `posted_session_at` is the session
  whose reminder was posted last.
- `schedule.ts` — pure, time-zone-aware weekly schedule math shared by the bot
  and the web app.
- `queries.ts` — read queries used by web and workers.
  `getCampaignAccess` resolves admin/member access in one database query.
- `recording.ts` — recording lifecycle, clip registration, and crash recovery.
  `recordRecordingHeartbeat` is the bot's once-a-minute sign of life for a
  recording it holds (`sessions.last_heartbeat_at`); it answers false once
  the session no longer records under that run, and the bot then ends its
  side. It also saves the voice channel and since when the bot is out of voice
  (`voice_lost_at`). While the session records, `recordingDoubtSql` reads both as
  `recordingDoubt`: `silent` after 3 minutes without a beat or a new clip, else `voice_lost`. A beat (and `stopLostRecording`) also clears a "Mark handled" given
  to an earlier stall of the run, so a later stall or stuck step shows again.
  `markSegmentReady` never loses a clip the recorder still holds after its
  session closed (the bot back after "Stop and process what was saved", or
  an upload retried later): it joins the transcription while the session's
  active run (the recording run or a later retry) is still transcribing,
  under that run's share lock so the barrier counts it (see "Session
  and run lock order"), and otherwise is kept under its own run, with its audio `ready`,
  transcription `failed` and `updated_at` untouched (so a stuck run's clock
  doesn't restart)
  (`LATE_CLIP_MESSAGE`), a gap an admin's "Transcribe N failed clips" picks up. Only a
  discarded clip, one of another run, or one whose row is gone is
  `refused`; its object is listed in `orphaned_objects`
  (`listOrphanedAudioObject`; for a row that is gone, by the worker when
  storage won't delete the upload) and the recorder deletes its copies. A clip already `ready` is `saved`, never
  refused, so a retried call never deletes accepted audio.
  A failed clip that the recorder looked for and doesn't have carries
  `LOST_CLIP_MESSAGE`, or `EMPTY_CLIP_MESSAGE` when its file held nothing
  (`lostClipSql`), and nothing waits for it; with any other error it is still
  tried (`UNSAVED_CLIP_MESSAGE` when nothing has looked yet), and the pages say so.
  `getOverdueClips` therefore lists those of finished and failed sessions too.
  `registerRecordingSegment` throws `SessionNotRecordingError` when the
  session no longer records, so the bot can tell a refusal from a failed query,
  and is safe to repeat. `registerLateSegments` registers clips recorded while
  the database was down, once it is back: also for a session that is closing or
  closed. A clip that seems to begin after `ended_at` is kept: a bot process takes
  none once it has ended a recording, and drops one it began after something else ended it, so a clock was set. Only `recording_stopped_at`
  refuses later clips: an admin stopped a recording the bot lost, and the bot may
  have recorded on. A clip that began before it but ran past it is cut there before
  its upload (`completeAudioSegment` in `@rainbot/worker`), and its `ended_at`
  is the stop from the start. So a clip whose end equals the stop may still be
  uncut: only one that ended before it is saved as it is. Such a clip is awaited while its run still records or
  transcribes, and otherwise starts as a gap. It refuses every clip of a
  session listed in `deleted_sessions` (`getDeletedSessionIds`), and throws for
  one that is merely missing: the bot deletes audio on a refusal, so a wrong or
  new database must never look like one. Both run on a small pool of their own
  (`TimeLimitedDb` in `client.ts`), whose connections are closed when an
  attempt takes over 10 seconds; the bot's other queries may take 30, so
  hung clips would otherwise use up the connections heartbeats need.
  `removeRecordedSegments` discards clips that should not have been recorded,
  whatever their state, and lists their audio in `orphaned_objects`. A discarded
  clip never comes back: whatever changes a clip's status asks for the status it had
  in the same statement, or locks the clip first.
  `getClosedSessionDirs` names the guild's closed sessions among the bot's
  leftover clip directories.
- `transcription.ts` — segment transcription checkpoints and aggregation barrier.
  `listTranscribedSegments` is the live transcript people see, so it leaves out
  the clips of voices left out in Who's who; the worker reads clips with
  `getTranscriptSegments`.
  A run that only puts a transcript together again (new names) takes over
  every saved clip (`takeOverClips`) and waits for none: one without a
  transcription becomes `failed` in that run. Before any run aggregates, the
  worker gives such clips the line the published transcript has of them
  (`getPublishedLinesToKeep`, `keepPublishedLines`), matched by clip id and put
  back under the clip's own voice, so names apply as usual; the rest are gaps.
  A re-transcription never clears a clip's text: it stays in `transcript`
  while the clip is pending, and only the new text replaces it. A clip that is
  given up on then goes back to `completed` with its earlier result
  (`hasEarlierResult`; `transcribed_at` on a pending clip marks one that heard
  nothing), and its `error` says why: an error on a completed clip means its
  text was kept (`countKeptTexts`, shown to site admins). A clip in which the
  provider hears nothing keeps its text too, with `HEARD_NOTHING_MESSAGE`, until
  every clip of the run is terminal (`settleSilentClips`): if the run got words
  out of any clip, the provider works, and those clips lose their text as
  silent; if not, they keep it. Only clips the run transcribed count, those with
  a `transcription_job_id`: a run that takes over a finished clip clears it.
  A clip that lost its text to older code gets the same error when nothing is
  heard in it, if the session has a published transcript: it is undecided
  (`undecidedWithoutText`), so `getPublishedLinesToKeep` gives it its line back.
  Without a line it stays silent and is no gap. Once the run a clip is in got
  words, the admin note leaves its kept text out (`runHeardWords`); a run that
  takes the clip over then writes `HEARD_NOTHING_BEFORE_MESSAGE`.
  When they gave a finished session nothing new (`gotNothingNew`), the run fails
  and its results stay, unless a clip it didn't transcribe has text that was never
  published (`hasUnpublishedText`); a session that never finished goes on with the text it
  has. So a session of nothing but invented text can't be cleared by
  transcribing it again. **Never
  set `transcript` to null to start work on a clip**: its audio may be gone.
  A failed session with transcribed clips and no transcript goes on from
  aggregation (`canContinueFromClips`).
  A clip's own transcription always wins, also an empty one, and a clip that
  was discarded or deleted gets nothing back. `takeOverClipsLeftBehind` frees
  runs that wait for clips of an earlier run, at worker startup and in
  `restartStuckRun`. `publishedGapSql` is the one rule for which clips are gaps
  in the published transcript: the session page and the failures page both
  list and count by it. A clip is one until people can read its words there,
  whatever a later run did with it: `storeAggregatedTranscript` notes the clips
  its transcript was made without (`session_artifacts.gap_segment_ids`), and any
  clip that came in later counts too, unless a run finds that nobody speaks in
  it. So never judge gaps by a clip's own status, which every run changes.
  `gapWithTextSql` tells those Libby has words of by now, from a run that failed
  before it published them: `startFailedTranscriptionRetry` then writes them with
  nothing to transcribe. Transcripts from before the column have null there. The
  next run notes them before it takes the clips over (`noteGapsBeforeRun`), and
  the worker reads their files once at startup (`listTranscriptsWithoutGaps`,
  `noteTranscriptGaps`); until then they go by the clips' status.
  A failures entry's `failedClips` is another number:
  every clip a retry would transcribe.
  A clip whose audio isn't in the bucket has `clipAudioNotFound` as its error,
  and a run whose clips without text all have it fails with the same said of
  the session (`noClipMessage`). Pages recognise both by their words
  (`clipAudioNotFoundSql`, `audioBucketSql`), so change them together. It is
  never final: a retry asks storage again, since the bucket's name may have been
  wrong. `startTranscriptRebuild` puts a lost transcript file together again
  from the clips' text, transcribing nothing. It refuses (`text-lost`) while a clip
  that wasn't a gap has neither text nor audio: its line was only in the lost file,
  so the recap knows more than a new one would.
  `startLateClipTranscription` starts one failed-clip retry without an admin,
  only for a session that failed because no clip had reached storage, or because
  all of its audio had expired, and whose clips have come in since
  (`onlyMissedLateClips`).
- `speakers.ts` — single-microphone ("room") uploads: the session and its
  speaker-detection job, recording what detection found as ordinary clips,
  Who's who names, remembered voices, and re-aggregating with new names.
  When detection failed there are no clips to transcribe again, so
  `startSpeakerDetectionAgain` finds the voices once more in a new run (admins'
  "Run again"). A recording ffmpeg refuses fails for good
  (`ROOM_RECORDING_UNREADABLE`), and the session page refuses another run. One
  that storage says it doesn't have fails at once too (`ROOM_RECORDING_GONE`),
  but another run looks for it again.
  Saving compares names (`speaker-naming.ts`): only a name that really
  changed starts a rewrite, in the same transaction, and only when the
  transcript or recap shown lacks it. Saving the same names again never does,
  whatever became of an earlier rewrite: only site admins retry those.
  `getSessionSpeakers` gives a left out voice's samples without their text:
  Who's who plays them, so the voice can be recognised and brought back, but
  quotes nothing it said.
  `speaker-turns.ts` holds the pure parts (clip planning, samples, voice
  matching, putting names on clips).
- `speaker-naming.ts` — which names a room recording's transcript and recap
  were written with: `sessionNamingSql`, a fingerprint of every voice's name,
  kept per run (`processing_runs.transcript_naming`, `recap_naming`).
  `recapNamesBehindSql` says a finished recap has other names than Who's who
  has now (`getSessionDetail`'s `recapNamesBehind`); `namesBehindSql` says so
  of the transcript too, for the failures page. `session_namings` keeps what
  each fingerprint stands for (`rememberNamingSql`, on every save), so
  `recapLeftOutSql` and `ledgerLeftOutSql` count the voices left out since the
  recap or the notes were written. While there is one (`notesHoldLeftOutSql`),
  only the session's own page shows them, with a note (a world page's
  "Mentioned in" doesn't quote such a recap either): Ask Libby, the world and
  the next session's recap get none until they are rewritten or the voice is
  back, and the world passes over a session whose rewrite failed as it does
  over one without notes (`rejoinWorld` puts it back while no later session is
  in). A failed world update can't be run again meanwhile and isn't listed
  (`worldUpdateRetry`'s `notes-withheld`). The world keeps what it took from a
  voice left out later: `voiceInWorldSql` tells whether a voice was in the game
  in the notes or the recap its session's world update was written from. Who's
  who warns by it before the voice is left out (`getSessionSpeakers`' `inWorld`
  of each voice), and `worldLeftOutSql` counts those left out now, for the note
  on the session's page (`worldLeftOut`). For a naming from before the table the page claims nothing, but its
  recap and notes are kept back too while any voice is left out. It never
  decides which lines are hidden: `getLeftOutClips` (`speakers.ts`) does, by
  each clip's own voice, and every reader of a transcript drops those lines
  with `withoutClips` (`transcript.ts`), whose `origin` keeps the times.
- `uploads.ts` — `createUploadedSession`, the one way an upload becomes a
  session, for the web app and the worker alike: once, however many of them try,
  and never one that was deleted. `storedUploadSchema` is the note kept meanwhile
  (`stored-uploads.ts` in `@rainbot/storage`). Its `storedAt` becomes `created_at` of
  the tracks, or of a room recording's first run: the days that audio is kept count
  from there (`audioKeptFromSql`), however late the session is made.
- `tracks.ts` — per-player ("tracks") uploads: the session, a segment per
  track and its `split-track` job in one transaction. A track waiting to be
  cut into clips has audio `recording`, which holds the barrier;
  `completeTrackSplit` swaps it (`discarded`) for its clips and their
  transcription jobs (its row keeps the file's key, by which `deleteSession` removes
  the file; nothing else counts it), and `failTrackSplit` makes an unreadable one a gap
  (`unreadRecordingSql`, which the pages tell from clips that aren't saved);
  `exhaustTrackSplit` fails the run (`failRun`) for a readable one whose
  split used up its retries. `unsplitTrackSql` (`unsplit-tracks.ts`) knows a
  track still waiting or exhausted: its whole recording is still stored, so
  "Run again" (`startFailedTranscriptionRetry`) cuts it in the new run and
  keeps what the other tracks' clips have. A track storage no longer has is a
  gap (`TRACK_RECORDING_GONE`) that the pages name the player of. It counts as uncut
  too, so a new run asks for it again; a finished session that gets nothing that way
  keeps its results (`tracksGaveNothing`), unless an earlier run got text that was never published
  (`hasUnpublishedText`, which also keeps Run again from being refused, `getMissedAudio`). So does one
  that ffmpeg broke on at every try (`TRACK_BREAKS_FFMPEG`), since a newer ffmpeg may get through it;
  but such a track never keeps a finished session from being transcribed again. Startup
  reconciliation and `restartStuckRun` queue a waiting track's split again
  rather than writing it off. A track that was cut but gave no clips is one in which
  Libby couldn't hear anyone (`getSilentRecordings`, `listSilentRecordings`): the
  session's page and the campaign's list name its player, or say "any of the
  recordings" when the finished session has no lines from its other files either and
  none of them failed (`nobody`). It is no gap, and nothing can run it again.
- `processing-runs.ts` — inference state, publication, and queue reconciliation.
  A run that went back for new names keeps the recap it had written;
  when a step it repeats then fails for good, `failProcessingRun` publishes
  that recap (`publishWrittenRecap`) rather than fail the run, keeping the
  error and `failed_step` on it. `recap_naming` still says which names it has.
  `startInferenceRegeneration` takes its naming from the run that made the
  published transcript, so a retry goes back for names that one lacks. A run
  that ends without lines keeps no recap, and publishing it also retires the
  session's notes (`retireNotes`) when voices are left out, so nothing reads
  what they said; a re-transcription that found no speech keeps the old notes.
  With everyone left out, `failProcessingRun` retires them too. Ending without
  lines checks for them in its own transaction (`hasLinesNow`), since another
  job may have put some in since this one read none.
- `silent-transcript.ts` — `transcriptSilentSql`, whether a finished session's
  transcript has no lines (nobody spoke, or everyone who did is left out),
  told by the run that made it, or the session's newest finished run, having
  finished without a recap. The world
  skips such a session instead of waiting for a recap, the backfill passes
  over it, and `startInferenceRegeneration` refuses it (`nothingToRecapSql`)
  unless names changed since. `keptResultsSql` is what the pages may call safe
  of a session: a recap, and a transcript that has lines (notes prove neither).
  A run that gives it a ledger later, because a
  voice was brought back, puts its skipped world update back in the chain
  (`requeueWorldUpdate`) while no later session was applied.
- `session-deletion.ts` — `deleteSession`, the one way a session is deleted
  (campaign DM or admin, from the session page). It lists the id in
  `deleted_sessions`, so the bot can delete clips it still holds. A session in the world can
  go only while no later session builds on it: in one transaction under the
  world lock it undoes every Ask Libby change applied after its world update
  (newest first, from their snapshots; the session's own recap and recaps
  rewritten since are left as they are), then removes what the update wrote
  (revisions, pages it created with their avatars, moments, recap links) and
  puts the rewritten pages' kind, player and timestamp back from
  `world_updates.pages_before` (updates from before it was kept leave kinds as
  they are, and the plan's `kindsKept` and `playersKept` say so). Changes that fixed the session's
  recap drop it from their snapshots. The caller passes the edit ids the
  dialog listed, and nothing is deleted if they no longer match. Its stored
  objects are listed in `orphaned_objects` in the same transaction. It waits
  while the session's world update is pending, or while an
  `update-campaign-world` job is queued or running and the session is a
  finished one the world hasn't settled. A session waiting for billing can be
  deleted, since it may wait for good. `getSessionDeletionPlan` gives the
  confirmation dialog the same answer. Session numbers are positions, so later
  sessions renumber themselves.
- `orphaned-objects.ts` — stored objects whose rows were deleted
  (`orphaned_objects`), listed, forgotten and put off here; `@rainbot/storage`'s
  `removeOrphanedObjects`/`sweepOrphanedObjects` remove them. The sweep first drops
  those a session uses by now (`forgetUsedObjects`). An object storage
  refuses waits an hour, doubling to a week (`attempts`, `next_try_at` in UTC),
  so refused objects never hold up newer ones.
- `run-failure.ts` — `failRun`, the one way a run becomes `failed`; it also
  queues the run's single Discord failure notice when /start asked for one.
  Only a recording run posts one, a minute later, so the bot can take it back
  (`settleFailureNotice`) after saying it in the message about the stop. A later
  run that fails stays quiet, unless the channel was only told that the recap
  waits for the audio: then the first one to fail posts the notice. A run that
  heard no speech while clips are missing (`failRunWithoutSpeech`) drops its
  notice only when a message really said that audio isn't saved
  (`unsaved_audio_told_at`, set by `noteUnsavedAudioTold`).
  The session becomes `failed` only if no run of it ever finished: a failed
  regeneration leaves a finished session `done` with its old results, and
  `getFailedRegeneration` tells admins about it on the session page.
- `run-session-status.ts` — `laterRunSessionStatus`: a run moving to a
  processing step leaves a finished session `done` (its results stay current
  until the run publishes) and sets the step on one that never finished.
  `getSessionDetail` and `getSessionProgress` report such a run as
  `regeneration`.
- `run-notification.ts` — gives a regeneration, re-transcription or retry run
  of a failed session the /start channel of its recording run, so a run that
  recovers the session posts its link. A done session's runs stay quiet, as
  do runs started while a recap link is still queued. A failure notice still
  queued is taken back, and the new run speaks for both. Its delay
  (`NOTICE_DELAY_SECONDS`) also holds the notice of a recording without a recap,
  so the bot can say that nobody spoke (`settleNoSpeechNotice`).
- `run-waiting.ts` — marks and clears a run's wait for the AI settings
  (`processing_runs.waiting_for`, also on `world_updates`); see the worker's
  AGENTS.md for when work waits instead of retrying. `waiting_since` is the
  hold's give-up clock: an ordinary failure ends the wait's reason
  (`interruptProcessingRunWait`, `recordProcessingRunError`) but keeps it,
  and only getting past the hold (`clearProcessingRunWait`) or the run ending
  clears it. It also stays put when the reason changes, so work moving
  between reasons (a 503 during a model swap, then 429s) still gives up.
  A world update keeps it the same way (`recordWorldUpdateFailure` ends the
  reason only; applying the update or its giving up clears it). A hold
  reports `began` (`markProcessingRunWaiting`, `waitWorldUpdate`) when the
  work was not held just before, read from the old row in the same
  statement, so a settings wait after an ordinary failure is logged again,
  once, on the first hold's clock.
  `waiting_reason_since` (on both tables) restarts with each new reason and
  is cleared with the reason; `listAiSettingsWaits` gives it as `since`
  (falling back to `waiting_since` for holds from before it), for the
  failures page's "waiting since".
- `storage-outages.ts` — buckets of the object storage the worker can't read
  from or write to (`storage_outages`). An ended outage keeps its row
  (`ended_at`): work held since before that hasn't tried again, so
  `heldForOutageSql` tells it from work held for one object that never comes.
  While one worker can't reach the storage and another can, both keep the row
  up to date (`checked_at`, `answered_at`) but it stays ended.
  `listAiSettingsWaits` calls them `cause: "storage"` and `"storage-object"`,
  and the badge counts a current outage once and each `storage-object` session.
- `kept-answers.ts` — a model's answer kept on its run while storing it fails
  (`processing_runs.kept_answer`). Whatever ends the run's step, or sends it
  back for new names, must clear it.
- `ai-outages.ts` — providers Libby cannot reach (`ai_outages`, one row per
  provider and job, since each job asks a different endpoint): records an
  outage once, claims probes one worker at a time, ends it, and lists them
  (`listAiOutages`, read by the admin AI and failures pages); see the
  worker's AGENTS.md for the probing rules. `listAiSettingsWaits`
  (`queries.ts`) lists every held session, settings waits and outages alike,
  and feeds the admin failures page.
- `ai-busy.ts` — providers answering 429 Too Many Requests
  (`ai_busy_providers`, one row per provider and job): `updateAiBusy` applies
  one change at a time under an advisory lock per provider and job, and
  `listAiBusy` lists them (read by the admin failures page). The worker's
  `busy.ts` owns the rules; `listAiSettingsWaits` lists the sessions they
  hold with `cause: "busy"`. `aiBusyHoldingSql` (`listAiBusy`'s `holding`,
  and what `countOpenSessionProblems` counts) says whether a provider's job is
  holding work now: past a single strike, not stale by the worker's
  `staleBusy` (`AI_BUSY_STALE_MS`), and with held work left (a held job's
  turn still ahead, or a run or pending world update waiting on that
  provider and job that is not a slow hold). The held provider and job
  pairs are worked out once per query (uncorrelated), helped by partial
  indexes on `waiting_for`. It only reads, so the row itself keeps the
  worker's rules and logs.
- `ai-slow.ts` — work held for a slow provider (a request with no answer
  within its timeout, sent again a minute later without spending an
  attempt). Nothing records the provider, and the work waits under the busy
  reasons, so a hold is slow when its queued or running pg-boss job carries
  `slowHolds` on its first delivery (`retry_count` 0: a retry reuses the
  payload while it spends attempts) (`slowHoldsSql`). The queues are read
  only while some run or world update waits under a busy reason (an
  uncorrelated EXISTS gate, checked once before the scan). `listAiSettingsWaits` gives such holds
  `cause: "slow"` and their `resendAt`; `countOpenSessionProblems` counts
  each slow provider and job once (`slowProvidersSql`, under the provider
  the job goes to now), leaving out sessions listed as failed or stuck.
- `discord-ask-answers.ts` — the Discord message ids of Libby's Ask Libby
  answers (`discord_ask_answers`), so the bot answers replies to them and
  nothing else of hers; pruned after 30 days whenever answers are recorded.
- `undeleted-clips.ts` — strangers' clips the Discord bot can't delete from its disk
  (`undeleted_clips`, one row per clip until its files are gone), for the failures
  page alone, an hour after the first refusal. An entry is handled once all its
  listed clips are, so a clip not listed before opens it again.
- `recorder-problems.ts` — trouble with the recordings folder, which only the Discord
  bot can see (`recorder_problems`, one row per kind). The bot writes and deletes it, so
  nobody marks it handled; it counts in the badge.
- `unused-clips.ts` — how many clips of a session the Discord bot couldn't put
  in it and keeps on its own disk (`unused_clips`, one row per session that ever had
  any; `saveUnusedClips`), for the failures page (`listUnusedClips`) and the
  session page (`getUnusedClips`, which counts them also once an admin deleted the
  files). It keeps their segment ids, so that one that is gone and comes back isn't counted
  twice. `noTranscript` says that the session is over without one or a recap, and nothing
  about its other clips. An entry marked handled opens again only when the bot
  finds a clip it hadn't seen.
- `session-problems.ts` — the admin failures page's one query over every
  campaign: failed sessions, finished sessions with transcript gaps, and stuck
  runs (no change for `STUCK_PROCESSING_MS`, still closing
  `STUCK_RECORDING_MS` after starting, or a stalled recording,
  `stalledRecordingSql`; a run held for the AI settings, an
  AI service outage or a busy provider is not stuck while pg-boss has a live
  job to wake it, but is once that job was lost; a stalled regeneration of a finished
  session is, though the session stays `done`; a room recording still
  finding its speakers is stuck only when pg-boss also has no live
  speaker-detection job, `liveRunJobSql`, since detection writes
  nothing while one attempt can take hours; an upload that waits only for its tracks
  to be cut is stuck only when a track has no live job, or when no track of any
  session was started or finished for `TRACK_QUEUE_STILL_MS`, or after
  `TRACK_WAIT_MAX_MS` without a change of its own), plus marking them handled.
  Clips the Discord bot couldn't use are listed apart (`unused-clips.ts`).
  A finished session whose transcript or recap lacks the names Who's who has,
  with no run going, is listed as `names`, by its newest run: every rewrite
  for new names that failed for good. One without lines or a transcribed clip
  isn't, since no name can give it a recap. Its retry is the session's Regenerate.
  So is one whose names are right but whose notes were retired when everyone
  was left out, once the rewrite for a voice brought back failed too
  (`notesLostSql`, `notesLost`): the world passes over it until it has notes.
  One that has no recap at all, since the last finished run had no lines, says
  so (`noRecap`) rather than that its recap has old names.
  `countOpenSessionProblems` also counts sessions held for the AI settings,
  once each and not when already failed or stuck, and each provider outage
  (`ai_outages`) once, however many sessions it holds, each busy provider
  holding work (`aiBusyHoldingSql`) once likewise, and each failed world
  update (`listFailedWorldUpdates`) no admin has marked handled.
  `listStuckWorldUpdates` lists world updates still pending (held or between
  attempts) with no change for `STUCK_PROCESSING_MS` and no live world job
  for their campaign (`liveWorldJobSql`, the same rule as `liveRunJobSql`),
  only when the chain would apply them next (session done, no later session
  applied, and the chain not waiting elsewhere, `worldWaitingSql`: no run of
  the campaign in progress, no earlier session it applies first); each counts once, its
  session's world hold not again, and none is marked handled. A chain that
  stopped at a session with no world update yet is listed by that session
  too (`stage` `not-started`, or `needs-recap` for a session from before
  ledgers that nothing is rewriting): the session the chain takes next
  (`worldHeadSql`, nextWorldStep's candidate), with no run of the campaign in
  progress, no live world job, and neither its runs nor the campaign's world
  updates changed for `STUCK_PROCESSING_MS` (`worldHeadActivitySql`). The
  head is looked up only for campaigns with a finished session that has no
  world update (one anti-join), and the live-job check runs once over both
  kinds (a materialized CTE, so it is not pushed into each branch). A
  `needs-recap` stop can be marked handled (`markWorldHeadHandled`,
  `handled_world_heads`: one row per campaign naming the session), so a
  dormant old campaign comes off the badge without rewriting its recaps; it
  is open again once the chain stops at another session, or the rewriting is
  started from the failures page and then lost. Other stages are
  never handled.
  The live-job checks (`liveRunJobSql`, `liveWorldJobSql`) test the run or
  campaign against an uncorrelated subquery, so the job table (which keeps
  finished jobs for a week) is read once per query, never once per run. The
  three queries run with JIT off (`readWithoutJit`: `set local jit = off`
  in their own transaction), since their planned cost passes Postgres's JIT
  thresholds on a large install and compiling took seconds.
  `session-problems.plan.db.test.ts` seeds 50,000 sessions and checks their
  plans read the job table once at most.
- `billing-waits.ts` — AI work waiting for a DM's billing. `claimInference`
  is the gate before every model call: a session whose DM has access goes on,
  one already let through (`sessions.billing_basis`) goes on until that work
  has finished once (`SessionAiWork`: its run, first world update, first recap
  links; a failed run doesn't end it), a finished one goes on while the trial
  has a free slot, using none, and otherwise it takes a trial slot,
  one claim at a time per DM (an advisory lock per DM, in user id order,
  before the session's row). Told no, the worker parks: `parkSegment` (the
  clip `pending` with no job id, and its run marked, in one transaction),
  `parkRun` (`processing_runs.billing_waiting_since`) or `parkCampaignWork`
  (`campaign_billing_waits`: the world chain, recap links or backfill).
  Parking clears any AI hold and its give-up clock, so a later outage starts
  a new one. `releaseBillingWaits` starts what may run, campaign work first,
  then each campaign's oldest parked session once the one before it is
  written and in the world; a live recording waits for no turn. The parked
  row decides, so any number of releases start a run once. `billingChanged`
  calls it for one DM after a subscription, credit or free access change, and
  never throws. `wouldWaitForBilling`, and `getStoppedSessionWait` for a
  stopped recording's Discord message, answer before anything is parked. `releaseRun` locks the run, then its clips that have no job;
  `parkSegment` locks a clip that has one, then the run, so the two never
  wait for each other.
  Waiting work must not hide work that may run. A parked run holds up the
  world only for later sessions, and only while the world needs its ledger
  (`parkedRunHoldsWorldSql`, shared by `nextWorldStep`, `getWorldProgress` and
  the stuck rules); `nextRecapLinkStep` passes over recaps it may not link and
  names one to wait at once only those are left. The world is still written
  strictly in order, so a session it needs first does hold up later ones.
- `audio-limit.ts` / `audio-waits.ts` — `AUDIO_KEEP_DAYS`, how long a rule on the
  audio bucket keeps files. Libby deletes nothing by it, and no value stops a
  service: one that can't be read counts as no limit (`parseAudioKeepDays`).
  `audioKept` gives one date for every reader, the last day on which all the audio is
  certainly there; `needsAudioSql` says which clips still need theirs. Each service
  saves its value at start (`announceAudioLimit`, `service_settings`), so the failures
  page can say when they differ. That audio is gone is never final and never stored as
  a block: `describeMissingClipAudio` says "expired" only when storage answered that it
  isn't there and it is older than the limit, and a run asks again
  (`getMissedAudio`). `listExpiredWaits`/`endExpiredWait` end a session waiting for
  billing only when no clip has text and none is still on the bot's disk (being recorded,
  or its upload failed and isn't lost); it fails
  without using a trial session. `listAudioReminders` lists sessions waiting for
  billing within `AUDIO_REMINDER_DAYS` of their date, each told once.
- `billing-wait-sql.ts` — the SQL for the same rules, shared with the
  failures page and the session pages. A parked run is not stuck or stalled,
  however old, unless billing is active, its turn has come and nothing in its
  campaign has moved for `STUCK_PROCESSING_MS` (`billingOverdueSql`): then
  the sweep isn't working.
- `stuck-run-check.ts` — the one rule for when a session's active run is
  stuck (`STUCK_PROCESSING_MS`, `STUCK_RECORDING_MS`, `runActivitySql`,
  `quietActiveRunSql`, `runJobAliveSql`), and for when a recording has
  stalled (`stalledRecordingSql`: status `recording`, and nothing has shown
  it alive for `recordingStallMs()`, `RECORDING_STALL_MINUTES`, 30 by
  default and at least 15, read per query, never at import: `recordingActivitySql` is the latest of its start, the bot's
  `sessions.last_heartbeat_at` and its newest clip's `created_at`; judged by
  evidence, never by age, so a long session the bot still beats for is never
  stalled, and one goes back to recording as soon as a clip or heartbeat
  arrives), used by `problemsQuery`,
  `restartStuckRun` and the pages players and DMs see, plus
  `readWithoutJit`. `getCampaignDetail`, `getSessionDetail` and
  `getSessionProgress` read `stallSql` with the session (no job table) and
  pass the rows through `withStalls`, which gives each a `stalled` flag
  matching the failures page's stuck list. A quiet run with no hold is
  stalled outright, as is a session still closing `STUCK_RECORDING_MS`
  after it started and a stalled recording (`stalledRecordingSql`). A quiet run that is held, finding speakers or waiting for its tracks to be cut costs one
  batched `runsWithoutLiveJob` read of the job table (JIT off), and is
  stalled when no job is live (or the tracks' queue stands still). A stalled session's `waitingFor` is null:
  nothing picks it back up until it is restarted. Pages with no such run
  never read the job table, and each answer is kept for a minute in one
  memo per process (`lostHolds`, which shares lookups still in flight), so
  however many pages and status streams ask, the job table is read once a
  minute at most per run. Tests clear it in `db-setup.ts`, and again after
  changing a job's state. `LostHoldMemo` takes the lookup it remembers, so
  world updates share the pattern keyed by campaign (`world-stall-check.ts`).
- `world-stall-check.ts` — the same for a finished session's world update,
  by `listStuckWorldUpdates`' own rule: `quietPendingWorldUpdateSql`
  (session-problems.ts, the "pending" stage's conditions, no job table) is
  read with the session (`worldStallColumns`), and only a quiet pending
  update costs a `campaignsWithoutLiveWorldJob` read (`liveWorldJobSql`,
  JIT off) through `lostWorldJobs`, one memo per process keyed by campaign.
  `withWorldStalls` gives `getCampaignDetail`, `getSessionDetail` and
  `getSessionProgress` a `worldStalled` flag, with `waitingFor` null when
  set, and `getWorldProgress`' `writing.stalled` follows the same rule.
  `getWorldProgress`' `writing.stopped` does the same for a chain stopped at
  a session with no world update (the `not-started` and `needs-recap`
  stages): `quietWorldHeadSql` (session-problems.ts, shared with the
  listing) is read with the head, and only a quiet head costs the same
  memo's lookup. It carries the stage, and whether an admin marked it handled;
  `writing.kept` and `failed[].kept` say what of the session is safe.
  Like `lostHolds`, a world job that comes back without the update changing
  reaches the pages within a minute; a restart touches the update, so it
  clears at once. A restart at a head with no update touches nothing, so
  `restartStuckWorldUpdate` forgets the campaign's memo entry once its job
  commits (`LostHoldMemo.forget`). Tests clear the memo in `db-setup.ts`.
  `world-stall.db.test.ts` pins every
  path against `listStuckWorldUpdates`.
- `world-chain-sql.ts` — `laterSessionApplied` and `worldUpdateRetry`, shared
  by `world-store.ts` and session-problems.ts without an import cycle.
- `world-requeue.ts` — `lockWorld`, and what puts a failed or skipped world
  update back in the chain. `rejoinWorldAfter` wraps every way a run fails, so
  a session skipped for withheld notes gets back in once they can be used; a
  run that ends without lines does the same with the notes it leaves. A session
  without lines never has withheld notes: `putAwayNotesWithoutLines` takes them
  out of use with the choice in Who's who, or when the run that is going then
  ends, and `reconcilePendingJobs` does it for ones from before. A failed world
  update left without notes becomes skipped (`skipWithoutNotes`), also when its
  last attempt fails after they went (`recordWorldUpdateFailure`). An update
  written from notes that aren't current any more is `stale`
  (`recordWorldUpdate`'s `ledgerId`), so the chain looks at the session again.
- `stuck-runs.ts` — the failures page's retries for stuck sessions, each one
  transaction holding the run row first (see "Session and run lock order"). `restartStuckRun` queues a
  stalled step again only while the run's last progress is still what the
  page showed and pg-boss has no live job for the run (`findRunJobs`:
  queued, retrying, active with a fresh heartbeat, or waiting in a
  dead-letter queue). Waiting clips get new
  job ids, so a late old job matches nothing; clips that never finished
  saving become gaps; later steps get one advance job whose id derives from
  the progress seen. A stuck speaker detection gets one new detection job
  the same way, checked against the detection queues
  (`SPEAKER_DETECTION_QUEUES`), after cancelling its old jobs whose worker
  stopped beating (`cancelUnfinishedRunJobs`), so one can't come back and
  run beside the new one. `stopLostRecording` closes a stalled recording
  (or a session still closing `STUCK_RECORDING_MS` after it started, with no
  clip changed in the last `STUCK_PROCESSING_MS`) and starts processing what
  was saved. It locks the session row first, then reads the evidence again
  in a statement of its own, so a heartbeat or clip that committed meanwhile
  makes it refuse (`still-recording`); a second click finds it `moved`.
  A run held for the AI settings, an AI service outage or a busy provider is
  restarted only once its job was lost, and keeps its wait (`waiting_for`,
  `waiting_since`), so the worker's give-up clock (`heldTooLong`) still
  counts from the first hold.
  `restartStuckWorldUpdate` wakes a stuck world update's campaign chain the
  same way: under the world lock, only while the update's last change is
  still what the page showed, `worldUpdateRetry` says `available`, the chain
  is not waiting elsewhere (`waiting`) and no world job is live
  (`findWorldJobs`); dead world jobs are cancelled first
  (`cancelUnfinishedWorldJobs`), and the update keeps its wait and attempts.
  For a session with no world update (`restartWorldHead`) it checks the same
  rules as the listing under the world lock, against the chain's last move
  the page showed; then it queues the campaign's world job, or for a
  `needs-recap` session the campaign's recap backfill (`backfill-started`),
  which rewrites the pre-ledger recaps oldest first, moves past a rewrite
  that fails, and queues the world job as it goes. A second click finds the
  job (`live-job`). A live backfill job counts as keeping the chain going
  (`findWorldJobs`, `liveWorldJobSql`), since it always queues the world job.
  `stuck-runs.db.test.ts` runs them against a real Postgres (`pnpm test:db`).
- `jobs.ts` — lazy pg-boss lifecycle, queue definitions, and transactional sends.
- `work-queue.ts` — `workQueue`, how the worker reads its `notify` queues: each
  loop looks for the next job as soon as it finishes one. With `boss.work`
  alone, jobs already waiting are picked up only every 30 seconds per loop.
- `database-outage.ts` — how the worker's jobs come through a database outage
  uncounted: `pingDatabase`, `renewJobClaims` for the jobs it still runs, and
  `putBackLapsedJob` for one whose last attempt lapsed. It changes pg-boss's
  rows itself, so check it when pg-boss is updated
  (`database-outage.db.test.ts` runs it against pg-boss's own supervisor).
- `stopped-work.ts` — recap links and recap backfills whose job used up its
  attempts (`stopped_campaign_work`). `listStoppedWork` lists one only while a
  session of it is left to do (`needsRecapLinksSql`, `needsRecapRewriteSql`),
  and `restartStoppedWork` queues it again. A new job that queues its own
  successor per campaign needs the same, unless something else shows that it
  stopped.
- `artifacts.ts` — shared metadata types for durable session objects.
- `session-notes.ts` — zod schemas and types for the session ledger and the
  sectioned recap, shared by the worker (structured output) and readers.
- `backfill.ts` — picks the next session a campaign recap backfill should
  regenerate.
- `world.ts` — the world wiki's page kinds and content shape, the zod schema
  for a session's world update, and `planWorldUpdate`, the pure function
  that turns one update into page revisions.
- `world-edits.ts` — hand edits to the world: the zod schema for a change
  set Libby proposes, and `planWorldEdit`, the pure function that applies it
  to the affected pages' whole history, plus the preview the card shows.
  `correctSpelling` fixes a misspelled name deterministically: it renames
  every page named by it (keeping the old spelling as another name) and
  replaces it, by whole words and keeping case, in every page's summary,
  facts, holder and references, every recap field and title, and the epic
  moments copied onto pages. Text already spelled right is left alone, even
  when the right spelling contains the wrong one ("Marla" to "Marla Venn").
  A rename onto a name any page already has is refused unless that page is
  merged first; a page with the old name merged earlier in the same edit
  keeps it as another name of the page kept, and the fix says so. Its preview counts each place and lists what still has the
  old spelling, including holders, references and the titles of older
  block recaps, which it cannot change (`describeSpellingCorrection` words
  it for Libby and the card); without a `remember` note it keeps one
  (`spellingNote`). A page renamed by a spelling fix or a rename moves to
  the slug of its new name (`moveRenamedPages`, an "Address" row in the
  preview): its old slug goes into `world_page_redirects`, and every
  revision's related list follows. It never takes a slug another page has
  or one redirecting to another page (it takes the next numbered one, and
  the preview's `slugTaken` says so), but takes back an old slug of its own
  and the slug of a page the same edit merges into it. A rename to the name
  a page already has moves it to that name's slug when it is free.
- `spelling.ts` — whole-word, case-keeping spelling fixes (straight and
  curly apostrophes alike, unless the fix only changes the apostrophe; a
  hyphen between letters or a combining mark continues a word, and a
  misspelling joined by a hyphen is counted as left), and their
  read-time form for stored text that is never rewritten: session ledgers
  (`correctLedgerSpelling`) and World changes records
  (`correctSessionWorldChangesSpelling`: each page's change and the update's
  report, whose name corrections keep what was heard and drop out once a fix
  makes the name the same as it).
- `spelling-fixes.ts` — `listSpellingFixes`, the spelling fixes of applied
  edits not undone, oldest first.
- `world-edit-store.ts` — holds Libby's proposals (`world_edit_proposals`; unapplied
  ones are purged a day after they are made, each time a new one is held, or
  deleted when the person cancels; applied ones stay),
  applies a held proposal by id in one transaction with a snapshot for undo, undoes it while nothing newer has
  written to the world (`worldEditUndoable`; `getUndoableWorldEditId` names
  the one edit that can be undone now, for page history), and lists the standing correction notes.
- `world-links.ts` — name matching and text linking. Free of database
  imports and exported as `@rainbot/db/world-links` so browser code can use it.
- `ask-libby-conversations.ts` — each person's Ask Libby conversation per
  campaign (`ask_libby_conversations`, the web pane's UI messages capped by
  `capAskLibbyConversation`), and where each restored proposal card stands.
  Only its owner reads it: every read takes the signed-in person's id, and no
  page, admin view or export lists the table. A save is kept only while the
  person is a member (or a site admin); `removeCampaignMember` deletes it in
  the same transaction, and the save locks the membership row so an answer
  finishing during a removal is not saved after it. Deleting the campaign or
  the person cascades to it. (A site admin removed as a player keeps access,
  so their saves still land.) Tool calls that never finished (an answer
  stopped or a page reloaded while a tool ran) are dropped on save and on
  read, since the model refuses a call with no result. Each save merges what
  the tab sends with what is stored (`mergeAskLibbyConversation`: the tab's
  copy wins, and it merges exchanges, so stored exchanges it lacks stay after
  their predecessor and a stored answer stays with its own question), so two
  tabs, or a reload racing the stopped answer's save, never lose an exchange
  or move an answer under a later question.
  `conversation_id` names the conversation: starting a new one sets a new id
  the pane chose and empties `messages`, and a save for any other id is
  refused, so a late save never brings the old conversation back. The upsert
  checks the id again, so when two tabs' first saves race, the second is
  refused rather than written into the first tab's conversation. One
  message is at most `ASK_LIBBY_MAX_MESSAGE_BYTES` (records Libby read are cut
  first) and the row at most `ASK_LIBBY_HARD_MAX_BYTES`.
- `world-store.ts` — world reads (snapshots as of a session, page detail,
  a session's changes), the ordered world update step, and avatars. Pages
  that only list or link world pages use `getWorldSummary`, which leaves out
  facts; `getWorldState` reads whole revisions and is for prompts.
- `transcript.ts` — the `Transcript`/`TranscriptSegment` JSON shape stored in
  transcript artifacts, plus display and inference formatting transforms.
- `ai-settings.ts` — AI providers and per-job model assignments (defaults and
  campaign overrides), and `resolveAiModel`, which picks a job's model for a
  campaign and decrypts the provider's key.
- `users.ts` / `billing.ts` / `dm-access.ts` — DM access, the session trial,
  subscription mirroring and webhook dedupe, and admin/sponsor grants (see
  the data model notes).
- `admin-ids.ts` — parses `ADMIN_DISCORD_IDS`, the Discord users the web app
  makes admins at sign-in (the bot reads it for `/link-campaign`).
- `admin-roles.ts` — site admin grants at sign-in and removals from the
  Members page, recorded in `admin_role_changes`, and their listing.
- `secrets.ts` — AES-256-GCM encryption of provider API keys with
  `SECRETS_KEY`, read lazily.
- `*.db.test.ts` — Postgres-backed tests of the recording, transcription and
  processing-run transitions, of deleting a session, and of world page history (in a non-UTC session
  time zone); `testing/` holds their setup and fixtures. See
  "Database tests" in the root `AGENTS.md`.
- `index.ts` — the package's **public API**. Export anything other packages need
  from here; consumers import from `@rainbot/db`, never deep paths.

## The client is lazily initialized — keep it that way

`client.ts` is a `Proxy` that defers reading `DATABASE_URL` until the first query.
This is deliberate: the web app imports `@rainbot/db` at build time, and reading
the env var at module load would break `vite build` (where `DATABASE_URL` is
absent). **Do not read `DATABASE_URL` at import time** or add top-level DB
connections.

## Query limits

The bot and the worker call `limitQueries()` before their first query: a query is canceled
after 30 seconds, waiting for a connection and for locks included, and fails
with `QUERY_TIMEOUT` at once, or 5 seconds later when the server doesn't
answer. In a transaction each statement gets its own 30 seconds, and the wait for
the transaction's connection comes on top. `isDatabaseUnreachable` counts only the second as an outage, for which
recovery never marks a session failed. Everything they do with the
database must therefore fit in 30 seconds per query and be safe to try again:
a query that ran out of time may have committed. Unused connections are closed after
30 seconds, since after a network failure each dead one would cost another
query its limit. Postgres itself ends a transaction it hears nothing more of for
60 seconds (`idle_in_transaction_session_timeout`): it may not notice a dead
connection for hours, and an unfinished `/start` would hold its server's place
in `sessions_recording_guild_unique` all that time. pg-boss's own connections get the same limits: it
reads its queues on them, also in the middle of a transaction that sends the
first job of a queue. The worker stores a model's answer again when its query was
canceled (`onceDatabaseAnswers`). Its startup and hourly queries, and
pg-boss's cleanup, have to fit too: with 20,000 sessions they do easily.

The web app calls `limitIdleTransactions()`, so only the last of these limits holds
there: its queries may take their time, but **no transaction may wait for a
request's body, the storage or a model**, since Postgres would end it after a
minute. Migrations have no limit.

## Session and run lock order

Every transaction that locks a session and its processing run follows one
order, or it can deadlock with the others (`stuck-runs.db.test.ts`, "session
and run lock order", pins each pairing that once did):

- **Holding a run:** lock the run `FOR UPDATE` first, in a statement of its
  own, then touch the session with nothing stronger than `FOR NO KEY UPDATE`
  (a plain `UPDATE` that leaves the key alone is that). Anything that
  reaches `failRun` or the transcription barrier without taking a session
  lock first complies, since both lock the run before the session; for
  example `markSegmentAudioFailed`, `markSegmentDiscarded` (both the run first,
  since `markSegmentReady` may be saving the same clip), `completeSegmentTranscription`,
  `failSegmentTranscription`, `failSpeakerDetection`,
  `claimAggregationIfReady`, `failProcessingRun`,
  `storeAggregatedTranscript`, `completeProcessingRun`,
  `finishClosingSession`, `completeSpeakerDetection`, `completeTrackSplit`,
  `exhaustTrackSplit` and `reconcilePendingJobs`. `restartStuckRun` locks
  the run alone, then runs its query with `{ of: processingRuns }`.
  `stopLostRecording` locks the run, then the session `FOR NO KEY UPDATE`,
  which still holds off the bot's heartbeat and clip registration.
  `saveSpeakerAssignments` locks the active run it read, then the session
  `FOR NO KEY UPDATE` (with no active run `FOR UPDATE`, since it may start
  one), each try in a savepoint: when the active run changed,
  rolling the savepoint back releases its locks before it tries again with
  the new run. When that run waits for billing past its transcript, a changed name
  sends it back to `aggregating`, so its transcript has the new names while it
  waits. Any other run finds them itself: it keeps the naming its transcript
  was made with (`storeAggregatedTranscript`), and `useNewNames` sends it back
  when the session's is another, before every inference stage and before it
  publishes.
- **Starting a run** (for example `startFailedTranscriptionRetry`,
  `startTranscriptRegeneration`, `startInferenceRegeneration`,
  `startSpeakerDetectionAgain` and
  `saveSpeakerAssignments` with no active run): lock the session `FOR UPDATE` first, and lock
  no existing run after it (the barrier on the run it just inserted is
  fine: nothing else can see that run yet). `deleteSession` locks the
  session `FOR UPDATE` too, and only goes on when no run is active, or when
  the active run waits for billing: then it first takes the run, the session
  and its clips `NOWAIT` (`lockWaitingSession`), so it never waits for a
  transaction that waits for it, and refuses as busy instead.
  `removeEmptyRecording` (a session in which nobody was recorded, taken away by
  the bot) takes the session and its run `NOWAIT` in the same way, and is
  refused when anyone holds them. It leaves no `deleted_sessions` row.
- **A clip and its run:** the run first (`lockRun`), also when the run is only
  touched after the clip: `completeSegmentTranscription`,
  `failSegmentTranscription`, `waitSegmentTranscription` and
  `failTrackSplit`. Deleting a session removes its runs before its clips, and
  a clip of a failed run may still be finishing then. (`parkSegment` takes the
  clip first, but never touches the run of a session that can be deleted
  without `lockWaitingSession`.)
- **A late clip** (`markSegmentReady`, `registerLateSegments`): the session
  `FOR KEY SHARE`, then the active run (`registerLateSegments`: the clip's own
  run) `FOR SHARE`, then the clip `FOR UPDATE`. The key share lock
  waits for a run starting, so that run is seen, and never blocks the
  session writes of transactions holding a run. The run's share lock waits
  for the barrier (`FOR UPDATE`), so a run still transcribing counts the
  clip. Everything else that takes both (`markSegmentAudioFailed`,
  `markSegmentDiscarded`, transcription completions) takes the run before
  the clip too, except `parkSegment` (above) and `reconcilePendingJobs`, which
  at the worker's startup updates clips without a job and then locks runs.
- **Several clips** (`removeRecordedSegments`): one transaction per clip, which
  locks only that clip, and the barrier in a later one. Holding a clip while
  waiting for another can deadlock with a late clip or a transcription
  completing, which hold the run while they wait for a clip. It is the one
  loop of queries here, over the few clips of someone who wasn't in the session.

## Count round trips

Production's database is in another region, so every query costs a network
round trip (each parameterized query takes two, and a transaction adds BEGIN
and COMMIT). Never query inside a loop: write many rows with one multi-row
statement (`excluded.<column>` in `onConflictDoUpdate`, `returning` for
generated ids) and enqueue many jobs with `enqueueJobs`. Run independent reads
with `Promise.all`, and bound a read by a subquery (`throughSession`) rather
than reading the bound first. A clip is uploaded only once
`registerRecordingSegment` returns, so it stays a single statement.

## Migrations

Workflow after any change to `schema.ts`:

```sh
pnpm --filter @rainbot/db db:generate   # writes drizzle/NNNN_*.sql + updates meta/
pnpm --filter @rainbot/db db:migrate    # applies to the DB in DATABASE_URL
```

- Migrations are **forward-only and append-only**. Never edit or delete a
  migration that has been committed or applied — add a new one.
- `drizzle/meta/_journal.json` and the snapshot files must stay in sync with the
  `.sql` files. Let `drizzle-kit` manage them; don't hand-edit. (If you must
  discard an _uncommitted, never-applied_ migration, delete its `.sql` +
  snapshot and revert the journal entry, then regenerate.)
- `pnpm check:migrations` (`scripts/check-migrations.ts`, run in CI) catches
  clashes between parallel PRs without a database: SQL files sharing a number
  or skipping one, snapshots that fork from the same `prevId` or break the
  id/prevId chain, a journal whose entries don't match the SQL files one to one
  (order, `idx`, `tag`, rising `when`, since the migrator skips a migration
  older than the newest applied one), and `schema.ts` changes with no
  migration. It runs `drizzle-kit check`, then `drizzle-kit generate` into a
  scratch copy of `drizzle/`: any file it would write, or a rename prompt it
  cannot ask, is drift. To fix a clash, delete your migration's SQL, snapshot
  and journal entry, rebase onto main, and run `db:generate` again.
- In production, the `db-migrate` compose service runs `db:migrate` on deploy;
  this applies both Drizzle application migrations and pg-boss schema migrations.

## Data model notes

- `session_artifacts` stores versioned S3 object metadata for transcripts and
  session ledgers (JSON typed as `SessionLedger`). Sessions processed before
  the ledger keep their markdown `detailed_record` artifacts, which chat still
  reads. `is_current` is switched atomically when a processing run
  publishes, so failed regeneration leaves old results intact. The one
  exception is a session's first transcript, which is published when it is
  aggregated: nothing older can be replaced, and a run that then fails in
  inference can regenerate its recap from it without transcribing again. Recap/title stay
  on `sessions` for fast listings and previews: `recap_sections` holds the
  structured `SessionRecap` and `recap` its markdown rendering (or a free-form
  recap from before recaps were sectioned).
- A transcript artifact is JSON typed as `Transcript` (see `transcript.ts`):
  every recorded segment, lossless (timestamp, userId, username, text,
  whisper's own per-segment metadata). LLM-facing formatting prepends the cast
  legend and replaces timestamps with elapsed `h:mm:ss` times, to the second,
  on each line where a new speaker starts (and once a minute in a long
  speech), which the model cites and the recap links back to. It happens in
  `formatTranscriptForInference`, not at write time — so improving that
  formatting later can be re-run over already-recorded sessions without
  re-transcribing. Both it and the display-oriented
  `formatTranscriptForDisplay` use Whisper's own `segments[]` (verbatim under
  `TranscriptSegment.whisper`) to explode each Discord voice activation into
  finer-grained per-utterance timestamps, which preserve chronological ordering
  despite background noise keeping an activation open long after someone
  stopped talking. Both formats drop individual sub-segments Whisper itself
  flags as noise — the pattern to extend for future formatting improvements.
- `sessions.source` says where the audio came from: `discord` (the bot),
  `tracks` (one uploaded file per player) or `room` (one uploaded recording
  of the table). A room session starts `detecting`; detection writes
  `session_speakers` (one row per voice, labelled `speaker:N` by talk time,
  with its turns, sample clip ids and voice embedding) and registers one
  clip per turn whose `user_id` is that label. Clips transcribe as usual, but
  the barrier holds aggregation until `speakers_confirmed_at` is set; names
  are applied when the transcript is aggregated (`applySpeakerAssignments`),
  so a voice can be renamed later and the session re-aggregated without
  transcribing again. A member's remembered voice is the mean embedding of
  their confirmed speakers in the campaign's other sessions.
- `campaign_members` has `role` (`dm` | `player`) and `characterName` (null for
  the DM). The cast legend and player management depend on these. The
  ledger, recap and world update prompts get every member
  (`getCampaignTable`) and render the same legend with `castLegendLines`:
  the DM as the game master, players with their character or "character not
  set", former players (removal deletes the membership, so these are people
  who played a character in a recapped session, from the recaps' table stats)
  when they were heard, and anyone else heard in the session as a guest. `getCampaignCast`
  (players with a character) still serves the bot, the transcript display
  and Ask Libby.
- The world wiki: `world_pages` holds a page's stable identity (slug, kind,
  avatar, the player whose character it is). Its content lives in immutable
  `world_page_revisions`, one per page per session that changed it, holding
  the whole `WorldPageContent` (facts with session citations, aliases,
  references, summary). Aliases are names that mean only that page;
  references ("the children", "the Captain") mean it only in context, so they
  are shown but never linked or used to match a session's pages. A name two
  pages share matches neither. The page "as of session N" is its newest revision from a session
  that started at or before N. `world_updates` records each session's update
  and its report (possible duplicates, name corrections, and renames it
  proposed but did not apply); sessions are applied oldest first. An
  established page keeps its name unless the session reveals its real name
  (`nameRevealed`, ignored when the new name `looksLikeRespelling` the old:
  a near spelling, or a word that sounds like one of the old name's, unless
  the new name extends the old one or the old one is a description or title;
  a partial guard, so the prompt still tells the model a respelling is no
  reveal)
  or its nameCorrections lists the current name as misheard;
  otherwise the new name becomes an alias and a proposed rename, which the
  session page shows only while the world still needs it
  (`openProposedRenames`). A session never gives a page a name another page
  answers to, one a person took off it (`removed.names`), or one a person
  renamed or respelled it away from (`retired`, kept by `rename` and
  `correctSpelling`; for edits from before `retired`,
  `listEarlierRetiredNames` reads them from the edits each time, and a page
  merged away passes them on), or one of
  its references. A session rename keeps the page's slug: only hand edits
  move slugs, since a session deletion's rollback would otherwise have to
  move it back, and a rename by hand to the name it has moves it.
  `world_page_moments` copies recap epic moments onto the pages of those who feature in them. `world_page_avatars` keeps every uploaded
  avatar; removing one only clears `world_pages.avatar_id`.
  `world_updates.changes` keeps what each update changed per page, so the
  session page never compares whole revisions; rows from before it existed
  are filled in the first time they are viewed. `world_recap_links` holds the
  phrases of each recap the linking model tied to a page, with the sentence
  for the page's "Mentioned in" list (null for threads a recap only carried
  forward and for loot holders). `world_recap_link_runs` records which version
  of the recap (`md5(recap_sections::text)`) was linked; links of a recap that
  changed since are ignored until it is linked again. Merges move links to the
  page kept, and undo moves them back. A spelling fix carries a recap's links
  over at once (`carryRecapLinks`: each phrase respelled, its occurrence
  counted again, its page kept) when it is the only thing that changed the
  recap, and undo puts the old links back. The edit locks those sessions
  before reading their links, so a linking run committing meanwhile is never
  overwritten. A linking run that finishes after its recap changed is moved
  onto the current text: carried exactly when the campaign's spelling fixes
  turn the text it linked into the current one, and otherwise keeping only
  the links whose phrase the field still holds as often as it did
  (`rebaseRecapLinks`), as a `rebased` run the next step links again. Links
  to pages that no longer exist are dropped, links the current text already
  has are kept, and a late failure is not recorded. Links shown under a
  failed run are carried too, as `rebased`.
- `world_edits` records each applied hand edit with a snapshot of every row
  it touched. Undo restores the snapshot and is refused once a world update
  or a later edit has written. `world_edits.pages` keeps what the edit did to
  each page it touched (`worldEditPageRecords`); a page's history lists the
  edit, and its undo, from it beside the session revisions, naming the member
  (`worldPageEditEntries`). Edits from before it was added have none.
  `worldPageTimeline` orders the history: each session at the time its world
  update wrote (`world_updates.updated_at`), so an edit made mid-session comes
  first; a session comes before an edit at the same instant. Those times, and
  an edit's undo, are `utcClockTimestamp()` (`clock.ts`) taken under the world
  lock: the database's clock converted to UTC, since timestamp columns hold
  UTC without a time zone and a bare `clock_timestamp()` or `now()` would be
  stored in the connection's `TimeZone`. (`defaultNow()` columns still assume
  the database runs in UTC.) Edits on a page later merged
  away show on the page it merged into, found from the redirects leading there
  and the merge edit's snapshot, naming the page they were made on. An edit
  that merged A into B and B into C moves A's rows straight to C
  (`finalMergeTarget`), and C's history still says A merged into B. World
  updates and edits take the same per-campaign advisory lock.
  `world_page_redirects` holds the old slugs of pages merged away or renamed,
  each leading to a page by id, so a chain of renames and merges always ends
  at the page as it is now. Undoing a rename puts the old slug back and
  leaves the new one redirecting to it (a session deletion's rollback
  doesn't, so the world is exactly as it was). New pages never take a
  redirect's slug.
  `world_corrections` holds the "Libby will remember" notes; ledger, recap and
  world update prompts include the active ones, so a rebuilt world follows
  them too. `listSpellingFixes` reads the spelling fixes of applied edits not
  undone; the session page and Ask Libby apply them to ledgers, detailed
  records and World changes as they read them, so undo restores those too.
- `users.is_admin` grants application-wide visibility into every campaign,
  the admin pages (AI providers and models, users), retries, and campaign
  creation. Web sign-in sets it for the Discord IDs in `ADMIN_DISCORD_IDS`
  (`parseAdminDiscordIds` in `admin-ids.ts`); it never clears it. A site
  admin removes admin on the Members page (`revokeAdmin` in `admin-roles.ts`),
  which refuses their own and the last admin's: it locks every admin row in
  id order first, so two admins removing each other at once can't leave none.
  Every grant and removal adds a row to `admin_role_changes` (whom, actor,
  action, source: `env`, `dev_sign_in` or `admin_page`, time).
- DM access (`users.ts`: `hasDmAccess` / `hasDmAccessSql`, the one rule):
  admin, `users.dm_free_access_since`, `users.dm_credit_until` in the
  future, or `subscription_status` in `DM_SUBSCRIPTION_STATUSES`. Without
  it Libby still processes `DM_TRIAL_SESSIONS` trial sessions
  (`trialSessionsUsedSql`: sessions in campaigns they DM that Libby has
  processed, `sessions.billing_basis` not null, and that haven't
  failed, plus `dm_trial_sessions_deleted`, which `deleteSession` bumps so a
  deleted session keeps its slot). A run started for a failed session takes a
  slot again or waits (`laterRunSession` clears its `billing_basis`), so a trial
  never gives more sessions than it has. `getCampaignDmState` (`billing.ts`) says whether Libby would process
  a campaign's new session and, if not, why it would wait; only Ask Libby
  refuses on it. Recording, uploads and linking never do, nor does creating a
  campaign while billing is on. `campaignRefusal` is the one rule for why
  sessions wait (and, with billing off, for who may open a campaign), for the
  web app's pages and the bot. Free access or credit an admin took back is told
  from the audit trail (`dmAccessEndedSql`), whichever ended last; the reason is
  null for a former site admin, and then no text names one;
  `getCampaignCreation` answers it for any Discord user, signed in or not. The subscription columns only mirror the billing provider
  (written by `applySubscriptionSnapshot`, newest fetch wins); admin grants
  and sponsored months go through `dm-access.ts`, which writes the
  `dm_access_grants` audit trail. Credit stacks from the later of now,
  existing credit and the paid period's end; a sponsored grant is unique by
  checkout id. `billing_events` dedupes webhook deliveries.
  Migration 0051 gave every DM of an existing campaign indefinite free
  access, with a `grandfathered` audit row.
- A failed session's clips (`getFailedSessionClips`, and `lateClips` and
  `lateClipStart` on a `SessionProblem`) tell the web app when storage, not
  Whisper, was the trouble, whether there is anything saved to run again, and
  whether Libby starts the transcription herself (`lateClipStartSql`, the
  conditions of `startLateClipTranscription`).
- A clip whose audio was never saved, or that Whisper gave up on, is a gap,
  not a failure: the barrier moves on once every clip is terminal and fails
  the run only when no clip was transcribed. A run whose transcribed clips
  hold no speech fails too while it has gaps (`failRunWithoutSpeech`): someone
  may have spoken in the missing clips. Lines of voices left out in Who's who
  count as speech there (`hasTranscribedLines`), and with every voice left out
  no clip is missed at all: such a session ends without a recap
  (`silent-transcript.ts`). The transcript artifact lists
  its gaps (`Transcript.gaps`, and by id in `gap_segment_ids`),
  `session_segments.ended_at` gives their
  length, and the session page says how much is missing. A failed-clip retry
  re-transcribes clips whose audio was saved (also those storage didn't have the
  last time) and leaves audio that never was as gaps.
- A ready audio segment and its `transcribe-segment` job are committed in the
  same transaction. Completing the last segment after session close advances
  the run and enqueues its `advance-processing-run` job atomically.
- `processing_runs.failed_step` keeps the status a run was in when `failRun`
  failed it. `handled_session_problems` holds the problems an admin marked
  handled, keyed by run and kind (`failed`, `partial`, `stuck`, `names`), so a later
  run that fails again is a new problem. A mark also stops counting when the
  trouble comes back under the same run: a stall counts as the one that was
  marked only while the run, or the queue its tracks wait in, hasn't moved since, and gaps only while none of them
  came in, was saved, was tried again or was left waiting by a failed run since (`gapsChangedSinceMarkSql`). `handled_world_updates` does the
  same for failed world updates, keyed by session with the update's
  `updated_at` at the time (`failed_at`): a retry that fails again moves
  `updated_at`, so it is open again. `handled_world_heads` holds the world
  chains stopped at a session from before ledgers that an admin marked
  handled, one per campaign with that session.
- Processing writes use conditional transitions so expired or redelivered
  pg-boss jobs are safe.
