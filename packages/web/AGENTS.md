# @rainbot/web — AGENTS.md

SvelteKit frontend (adapter-node) with Discord OAuth. Reads session metadata
from Postgres and private transcript/detailed-record objects from S3-compatible
storage; manual ingestion also writes activation audio. See the root `AGENTS.md`
for workspace-wide conventions.

## Layout

- `src/routes/` — pages + `+page.server.ts` loaders and `auth/` OAuth endpoints.
- The session transcript tab (`SessionTranscript.svelte`) loads lines a page at
  a time from `transcript/lines` (start, end, before/after a line key, or
  `at=<seconds>` for `#at-<seconds>` citations). Lines are Whisper
  sub-segments ordered by when they were said, the same as the inference
  transcript. A finished transcript comes from its artifact (cached by id); a
  live one from `session_segments`. The SSE endpoint `transcript/events`
  streams lines from clips transcribed since the page's cursor, plus status,
  until processing ends. The component does its own scroll anchoring
  (`keepPosition`) and turns off the browser's while mounted. A finished
  transcript keeps about `KEEP_LINES` lines on the page: as pages load,
  whole turns far outside the viewport are dropped and the loading row
  pages them back in, so a four-hour session stays a few hundred rows.
  Pages load one at a time (`pageIn`), since a drop on one side would
  leave a page loading on the other with nothing to join onto. Dropping
  the turn that holds focus first moves focus to the time link of the turn
  at the reading line, so a screen reader stays where you are. Rows are its
  turns, numbered for screen readers with `aria-posinset`/`aria-setsize`
  from the page's `firstTurn`; epic moments sit inside the turn they
  precede, and jumps put the turn's own line at the reading line. Since the
  browser's find can't see dropped rows, Ctrl/Cmd+F focuses the
  transcript's find bar when focus is on the page or in the transcript and
  the bar is usable; a second press, a dialog, Ask Libby (focus, a click or
  a selection there) or another field leaves it to the browser.
- Transcript layout: elapsed time, character (player beneath), text; the
  campaign DM's turns (`dmUserId`) read as shaded narration. The find bar asks
  `transcript/search?q=` for the matching lines in the session, 1,000 at a
  time: the first search sends `from=<line key>` at the reading line and
  gets the chunk around that match (every match, when there are no more
  than 1,000), with `current` the one to go to; `offset=` (plain digits)
  fetches the chunk holding the next or previous match. It steps through
  all of them, loading `around=<line key>` when a match is outside the
  loaded window;
  live lines that match join the results. A finished transcript also
  gets a timeline rail (speaker bands from `transcriptTimeline`, markers from
  the recap's `at` fields) and inline epic moments.
- Speakers' colours come from `speakerSlots` in `lib/speakers.ts` and the
  `--speaker-1` to `--speaker-8` tokens in `app.css` (one set per theme). No two
  speakers of a session share one until all eight are used, and a campaign's
  first eight members keep theirs in every session. Give it the campaign's
  roster (`listCampaignRoster`) and always show the name with the colour.
  `speakers.test.ts` checks the tokens' contrast and colour blindness.
- The Detailed Record tab (`?tab=record`, old links use `?tab=summary`) shows
  the session ledger (`SessionLedger.svelte`), or the markdown detailed record
  for sessions processed before the ledger. Entity, thread and loot names link
  to world pages as of the session by exact name or alias. It and the World
  changes tab show stored text with the campaign's spelling fixes applied
  (`listSpellingFixes`).
- While a session is recording, closing, transcribing or summarizing, the
  session page shows only the live transcript (no tabs); when the stream
  completes it moves to `?tab=transcript`.
- A finished session that an admin regenerates, re-transcribes or retries
  stays `done`, with every tab and its current recap and transcript, until
  the run publishes. The page reads the run from `session.regeneration`
  (`kind`, `step`, `startedAt`; null otherwise) and its hold from
  `session.waitingFor`, and shows them in one banner (`regenerationBanner`
  in `$lib/sessions`, which updates from the stream); the transcript tab's
  note follows the run's step (`transcriptNote` with `step`), and a blocked
  world-update retry says why (`worldRetryBlockedMessage`). A run that
  publishes a new ledger puts a failed world update back in the chain itself
  while no later session is in the world, so for a failed update the World
  changes tab reads `getWorldUpdateAfterRegeneration`: everyone sees
  `failedWorldNote` (it promises a retry only for a recap rewrite, since a
  re-transcription that hears nothing writes no ledger), and admins also see
  `worldRetryBlockedMessage`. The manage menu waits.
  `transcript/events` sends `regeneration` in its status events and stays
  open until the run ends, so the page follows it and reloads when it does.
- `$lib/silent-recordings.ts` words the notice about a per-player upload's files in which
  Libby couldn't hear anyone, for the session page (also live, by the stream's `silent`
  event) and the campaign's list. A file may really have no speech, so it claims no
  loss. What to do about it shows only to a member who can delete the session at
  that moment, and only while Libby would work on a new upload. Names in it are marked
  (`isolateName`) and shown in a `<bdi>` by `WithNames.svelte`.
- A session Libby is holding, for the AI settings or a provider it can't
  reach, shows an "On hold" notice with the reason (`sessionWaitNotice` in
  `$lib/sessions`); the hold clears itself, so there is nothing to click.
- A session whose run `/admin/failures` lists as stuck comes with `stalled`
  from `@rainbot/db` (`withStalls`) on the session page, the campaign list
  and the status stream alike, with `waitingFor` null (a held run whose job
  was lost is stalled, not on hold). `sessionState` makes it "Stalled" in
  the On hold amber with a static dot, with a note by step
  (`STALLED_NOTES`: Libby stopped partway through, and "Libby is aware of
  this and looking into it."); the campaign list says `STALLED_SUMMARY`
  under the title. A stalled recording (no clip and no bot heartbeat for
  `RECORDING_STALL_MINUTES`) is "Stalled" the same way, with
  `STALLED_RECORDING_NOTE`, and no live dot, "so far" or "Listening"; it
  goes back to Recording by itself once audio or a heartbeat arrives. A stalled regeneration says so in its banner
  (`regenerationBanner`), keeping what was there before. The transcript tab
  says only that there is no transcript yet. Nothing promises Libby picks it
  back up, and it goes back to the step by itself once the run moves.
- A recording Libby is out of voice for, or waits in voice for someone from the session, comes
  with `recordingDoubt` `voice_lost` the same way (`sessions.voice_lost_at`, set
  by the bot's heartbeat). `sessionState` gives it the phase `not_recording`: "Not recording"
  in the On hold amber with a static dot, and nothing that says Libby is
  listening. One with no heartbeat or new clip for 3 minutes comes with `silent`
  instead, whatever the bot last said: phase `maybe_recording`, "May not be
  recording", styled the same. The bot may be cut off from the database and
  still recording, so nothing there says that nothing is recorded. After
  `RECORDING_STALL_MINUTES` of that it turns "Stalled".
- A finished session whose world update `/admin/failures` lists stuck comes
  with `worldStalled` (`withWorldStalls`, with `waitingFor` null), and
  `getWorldProgress`' `writing.stalled` likewise. `sessionState` gives it a
  `worldStallNotice` (`worldStalledNote`) in place of its hold: the session
  page shows it in an amber banner labelled `WORLD_STALLED_LABEL` ("World
  update stalled") with a static dot; the World changes tab doesn't repeat
  it (`worldStallShown`) and says only that Libby hasn't added the session
  to the world yet, not "still updating"; the campaign list says
  `WORLD_STALLED_SUMMARY`, and the empty world's note (`emptyWorldNote`)
  says Libby stopped partway through the first pages, is looking into it,
  and what of the session is safe (`safeNote`: only a recap it has and a
  transcript with lines, `KeptResults` from `@rainbot/db`). A chain the failures
  page lists stopped at a session with no world update
  (`writing.stopped`) is "stopped before writing the first pages", naming a
  needed recap rewrite for `needs-recap`, never that Libby is writing; it
  says only that Libby is aware once an admin marked it handled, calls the
  recap and transcript safe by the same rule, and tells site
  admins the failures page's action for the stage.
- The session page's ⋯ menu offers the campaign's DM and admins "Delete
  session…": a dialog confirms, listing the world rollback and the Ask Libby
  changes it undoes (or says why Libby can't), and the `delete`
  action checks `requireCampaignManager` itself, then removes the rows and the
  stored audio and artifacts (`$lib/server/session-deletion`). The form sends
  the ids of the changes it listed (`edit`), so a change applied while the
  dialog was open stops the delete and the dialog shows the new list.
- The session page's manage menu (regenerate recap and title, regenerate
  transcript, transcribe failed clips again, run a failed world update
  again) and the failure panel's action are for site admins only
  (`users.is_admin`, checked again by each action). A campaign's DM and its
  players don't see them.
- Nothing Libby resumes by herself gets a retry button: holds for the AI
  settings, an outage or a busy provider, and world updates still within their attempts,
  show only their state. A failed run is a real failure (retries used up,
  or retrying can't fix it), so admins see its cause, what to change
  (`fix` from `describeSessionFailure`, linking to AI providers where that
  is the place) and one "Run again" for after the fix. Sessions whose only
  problem is lost audio get "Finish without lost clips" instead.
  A per-player session with tracks that were never cut (`countUnsplitTracks`)
  has only the failure's "Run again", which cuts them and transcribes what is
  missing. A player whose track is gone is named in the note about gaps
  (`goneTracksNote`, which claims
  nothing missing from a transcript or recap the session doesn't have), and clips the storage kept failing on get advice about
  the storage, not the provider (`clipFailureFix`).
- A failed session shows a plain reason from `describeSessionFailure`
  (`$lib/server/session-failure.ts`) and what happens next, the same panel
  for the DM and players. User-facing text speaks as Libby, the librarian
  mascot, who owns the problem. A failed run never restarts by itself, so
  every failure says "Libby is aware of this and looking into it." and never
  that Libby will pick it back up; only a held session (below) says that, and one
  whose audio had expired before a clip came in late (`partlyExpired`), which Libby
  starts again.
  Never "the Libby team" or "your admin", and never claim anyone was
  notified. The raw error is for admins only. A session Libby is holding,
  for the AI settings, an AI service outage (`transcription_unreachable`,
  `recaps_unreachable`, `diarization_unreachable`) or a busy provider (`transcription_busy`,
  `recaps_busy`, `diarization_busy`), is not failed: it shows an "On hold" notice instead
  (`sessionWaitNotice`), which says Libby picks it back up, because the worker
  requeues held work and resumes it by itself (see the comment on
  `sessionWaitNotice`). `sessionState` drives the pill and banner and never
  puts a failed session on hold, and only a failed session has a failure
  panel, so the two never show together. With the panel showing, the recap,
  transcript and World changes tabs don't repeat that Libby couldn't finish.
  A finished session whose world update gave up says so in its World changes
  tab (`worldUpdateFailedText`), and the world index and the campaign
  page's World card say the same (`emptyWorldNote`): Libby is aware of it and
  looking into it (`/admin/failures` lists it for site admins), and what
  the session has is safe (`safeNote`). Once a later session is in the world,
  both say Libby can't add it any more (`worldTooLateText`), and never that she
  is looking into it, also while the session is regenerated. It promises no time and offers the
  DM no retry: only a recap rewrite or a site admin's Run again (in the
  session menu or on `/admin/failures`, the same label in both) puts it back. "Libby couldn't reach her AI service" as a failure
  reason now only fits runs that failed before outage holds, or dropped
  connections that used up their retries; work held through an outage or for
  a busy provider past `AI_OUTAGE_MAX_HOLD_HOURS` fails with its own reason.
- `/admin/failures` lists failed, gappy and stuck sessions from every
  campaign (`listSessionProblems`, shaped by `$lib/server/session-problems.ts`)
  for site admins only, plus sessions held for the AI settings
  (`listAiSettingsWaits`) as "Waiting on AI settings", each once, never
  beside the same session's failure, with "Fix in AI providers". Holds clear
  themselves and can't be marked handled. Nor can the bot's trouble with its
  recordings folder (`getRecorderProblem`), which the badge counts. Uploads still without a session
  after an hour (`listStuckUploads`) have a section of their own, read from
  storage, so the header's badge leaves them out. Sessions are named with
  `sessionTitle`, like everywhere else. Nothing Libby resumes by herself
  (holds, outages, world updates within their attempts) gets an action. A
  failed run, gaps Libby couldn't transcribe and a failed world update are
  real failures: the reason, "To fix" (the `fix` from
  `describeSessionFailure`, linked to AI providers where that is the place)
  and one "Run again" for after the fix; lost audio gets "Finish without
  lost clips" instead. Audio that isn't in the bucket is said as such, naming
  the bucket (`audioNotFoundFix`), and keeps "Run again". Gaps stay listed, and in
  the session page's note, until a run has published their words: while one is
  under way (`running`) the entry has nothing to run, and says so unless the run is
  held or stuck, which has its own entry; clips Libby
  has transcribed since (`gaps.transcribed`) are "not in the transcript yet", with
  a "Run again" that only writes them. With `AUDIO_KEEP_DAYS`
  set, audio past its date is said to have expired instead (`audioExpiredFix`),
  and Run again asks storage first (`findMissedAudio`): 409 while it still has
  none. Wrong or differing values of the setting are warnings at the top
  (`audio-warnings.ts`), counted by the badge and never handled. Every promise about
  keeping audio goes by the layout's `audioKeepDays` and `$lib/audio-kept.ts`; without
  a limit the words are as they were. Those post to the session page's own actions, which
  check `users.is_admin`; stuck ones post to the page's `restartStuck`
  ("Restart this step") or `stopRecording` ("Stop and process what was
  saved"), which call `restartStuckRun`/`stopLostRecording` and refuse a run
  that moved since the page loaded (a stalled recording: one the bot sent a
  clip or heartbeat for since). A room recording stuck finding its
  speakers gets "Restart this step" too, which reads the whole recording
  again. One that waits only for clips the bot hasn't saved (`waitingClips`)
  says so, with what to check, and a quiet "Go on without them": the same
  action, which makes them gaps. "Mark handled" hides a problem from the
  counts on the header's Admin link and the admin tabs (root layout
  `openFailures`, which counts holds too). Providers Libby
  can't reach (`listAiOutages`) show apart, under "AI service outage", with
  the provider, since when and the next check, and the sessions held for an
  outage (`cause: "outage"`) are listed there rather than as holds. An outage
  has no "Fix in AI providers" (no setting fixes it) and clears itself when
  the provider answers. The badge counts each outage once, not each session
  it holds, and no session is listed under an outage and as failed or stuck.
  Outages and busy periods are per provider and job (#130), so each entry is
  titled with both ("Home GPU · Transcription"), a provider down for two jobs
  shows two entries, and the badge counts one per provider and job.
  Providers too busy to take more requests (`listAiBusy`, those
  `holding`: with held work left) show the same way under "Busy AI service", with since
  when, when the next request goes and the sessions each job holds, and the
  sessions held for them (`cause: "busy"`) below; no action, counted once
  each, and never beside the same session's failure or stuck run.
  While Libby can't reach the object storage (`listStorageOutages`), one entry
  shows under "Storage out of reach" with the sessions it holds, counted once.
  Sessions still recording stand apart there (`recording`): they have no limit.
  A session held for one object, while the storage answers otherwise (`cause:
"storage-object"`), is a "Waiting on storage" entry of its own
  (`storage-hold`), with no action. Both clear themselves.
  When audio and artifacts share one bucket (`sharedBucketName` in
  `@rainbot/storage`), a warning with the steps to separate them comes first.
  The badge counts it (added in the root layout), and it stays, without "Mark
  handled", until the setting is changed.
  A world update still pending with no world job left to wake it
  (`listStuckWorldUpdates`) is "World update stuck", with "Restart this
  step" (`restartStuckWorld`, calling `restartStuckWorldUpdate`, which says
  why it refuses); it hides that session's world hold and is never marked
  handled. A chain stopped at a session with no world update is listed the
  same way, worded by its `stage`: never started ("Restart this step"), or a
  session from before session notes whose recap must be rewritten first
  ("Rewrite old recaps", which starts the campaign's recap backfill). That
  last kind also has "Mark handled" (`markable`, kind `world-stuck` keyed by
  session, `markWorldHeadHandled`), so a dormant campaign can come off the
  badge without the rewrite; it comes back once the chain stops at another
  session.
  A campaign's recap links or recap rewrites whose job used up its attempts
  (`listStoppedWork`) are "Recap links stopped" and "Recap rewrite stopped",
  one entry per campaign, named by the oldest session not reached. Their
  button (`restartStoppedWork`) is the fix, so there is no "Mark handled"; an
  entry goes by itself when nothing is left to link or rewrite. A stopped
  rewrite replaces the campaign's `needs-recap` entry.
  World updates that gave up (`listFailedWorldUpdates`) are their own kind,
  "World update failed", listed even beside a failure of the same session's
  run. "Run again" shows only when `retry` is `available` and posts
  to the page's own `retryWorldUpdate` action (`requestWorldUpdateRetry`,
  admin-checked), which says what happened for each result; for
  `later-sessions` and `session-unfinished` the reason says why there is
  nothing to run. One whose notes are withheld (`notes-withheld`) isn't
  listed: its "Left-out voice in recap" entry says what to do. "Mark handled" keys them by session and failure
  (`markWorldUpdateHandled`), so one that fails again comes back.
  Clips the Discord bot couldn't use (`listUnusedClips`) are "Unused clips",
  listed even beside another entry of the session: the folder on the bot's
  computer, and nothing to run or download, since they may hold a stranger's
  voice. The entry goes once the bot finds the folder empty; "Mark handled"
  works without the bot. The session page says it to everyone who can open it,
  as a count only (`missingAudioNote`), never why or where.
  Clips that may be of somebody from outside the session and that the bot can't
  delete (`listUndeletedClips`) are "Clip not deleted" (kind `undeleted`), with the
  folder and the clips' ids. The session page doesn't say it: nothing of the session is missing.
- `campaigns/[id]/schedule` — DM-only session schedule and recap rotation,
  linked from Discord's `/reminder`. Pages that need a login redirect to
  `loginHref(url)` (`$lib/login`), which is Libby's login page
  `/auth/login?returnTo=<path>`, never straight to Discord: the redirect can
  end a form submission, and `form-action 'self'` blocks one that ends at
  discord.com. Its button, and the "Log in" links people click, use
  `discordLoginHref`, which is `/auth/discord?returnTo=<path>` and redirects
  to Discord. The callback returns to that path (same-site paths only). Login
  links built in the browser pass `page.url`, so `#at-…` anchors survive
  sign-in.
- `campaigns/[id]/ingest` — "Upload a session", open to any campaign member.
  "One recording of the table" streams the file as the raw body of a POST to
  `ingest/recording` (XHR, for the progress bar) straight into the audio
  bucket, with the date played and a hint of how many people talk. "A file
  per player" is the multipart Craig form, with the same date played (sent
  first, as an ISO time from the browser's zone, and required before any
  recording is kept), posted to its action with XHR and
  `x-sveltekit-action` for the same progress bar (`UploadProgress.svelte`;
  `uploadOutcome` in `$lib/upload-result` reads the action's JSON answer).
  Its action reads the form a part at a time (`multipartParts` in
  `$lib/server/audio-upload`, never `request.formData()`, which would hold
  the whole upload in memory) and streams each file to the audio bucket as
  it arrives; the worker cuts each into clips. Both routes then call `keepUpload`
  (`$lib/server/keep-upload`), which leaves a note beside the stored audio,
  makes the session, and tells the person what was saved: when the database is
  away the note stays, the worker makes the session from it, and the answer is
  `pending`. "Nothing was added" is said only when nothing was kept. The browser
  names each upload (`$lib/upload-ticket`, in localStorage until the answer has
  come; it goes by the files alone) and the session's id is a hash of that name with the
  person and the campaign, so an upload sent twice is one session and nobody
  reaches another's. After its session was deleted, the next id follows from the same
  name (`sessionIdToFill`), so a browser that only knows that name still finds what
  it sent (`whatBecameOf`). The details of the try that arrived first count, and the page
  says so when the form has others now (`EARLIER_DETAILS_KEPT`). When
  the answer is lost, the page asks `ingest/uploads/[uploadId]` what became of it. Neither goes by a file's name: `fileProblem`
  (`$lib/audio-file`) looks at its first bytes and refuses only what surely
  holds no sound, since the worker's ffmpeg reads far more than a list of
  endings would hold. The page asks it before sending anything, the server
  again before storing. The page also asks `ingest/speakers` first who is in the
  campaign now, since a track whose speaker left is refused. A track the server refuses never costs the others:
  they become the session, and the answer (`saved`) says what was left out.
- `campaigns/[id]/sessions/[sessionId]/speakers` — Who's who for a room
  upload: each detected voice with its talk time, samples (served from the
  artifact bucket by `speakers/[segmentId]`, only for sample clips) and a
  quote; any member names it as a member, a guest, or not part of the game.
  Only a changed name writes the session again. When that failed for good,
  the session page says the recap may still use the earlier names
  (`RECAP_NAMES_BEHIND_NOTE`), except to a site admin already told that a
  regeneration failed.
  A voice left out disappears from the transcript as soon as that is saved
  (`sessionTranscriptLines`), and comes back as fast. The recap and the
  detailed record stay, with a note that they may still hold what it said
  (`leftOutNote`), until they are rewritten.
  The session page shows a room upload's steps from `getRoomProgress`,
  streamed as the `progress` event of `transcript/events`.
- `src/hooks.server.ts` — session cookie verification + theme injection.
- `src/lib/server/` — `env.ts`, `session.ts` (HMAC cookie), `discord.ts` (OAuth).
- Wall-clock times go through `src/lib/dates.ts` (`formatDate` with a
  `DATE_FORMATS` preset: "Dec 19", "Dec 19, 2026", "Dec 19, 2026, 9:42 p.m."
  and so on), in the reader's time zone. Render one with
  `<LocalTime value format>` (`$lib/components/LocalTime.svelte`), which
  writes a `<time datetime>`; `format` can also be a page's own function for
  wording like "3 days ago" that falls back to a date. For a time inside a
  string (a title, an attribute) pass `readerTimeZone()` from
  `$lib/reader-time.svelte` to `formatDate` or `sessionTitle`. The browser
  keeps its IANA zone in a `tz` cookie (set on mount, updated when it
  changes); `hooks.server.ts` validates it with `parseTimeZone`
  (`$lib/time-zone`) into `locals.timeZone`, the root layout's data carries
  it, and the layout calls `setReaderTimeZone` before anything renders, so
  SSR and hydration both use the reader's zone (Svelte context on the server,
  module state in the browser). Without the cookie both render UTC in the
  same format, and the root layout's onMount flips `readerTimeZone()` to the
  browser's zone and every time re-renders. Never call `toLocaleString` and friends on
  a date in a page: it renders the server's zone. Elapsed offsets into a
  session are not wall-clock times. The schedule page writes times in the
  campaign's own schedule zone on purpose.
- `src/lib/components/`, `src/app.css`, `src/app.html`.

## Checks

`pnpm --filter @rainbot/web check` (svelte-check). This is the typecheck for this
package — plain `tsc` is not used here.

`pnpm --filter @rainbot/web test` (vitest). Route tests call the real
`+server.ts` / `+page.server.ts` handlers with `@rainbot/db` mocked; they run
without the SvelteKit plugin, so they mock `$lib/server/env` rather than
`$env`. `src/test/route.ts` builds request events and reads what a handler
returned, threw or redirected; `src/test/campaign-access.ts` is an in-memory
campaign with a DM, a player, a site admin, an outsider and a removed player,
for checking every role against a route. Ask Libby's tests script the model
with `MockLanguageModelV4` from `ai/test`; no test calls a real model.

## Deployment gotcha — do not undo

adapter-node emits the app's runtime dependencies (`svelte`, `@sveltejs/kit`,
`marked`, `drizzle-orm`, `postgres`) as **bare imports in the per-route server
chunks**, so they must exist in `node_modules` at runtime — the build is _not_
fully self-contained. Consequences that are load-bearing:

- `svelte` and `@sveltejs/kit` are in **`dependencies`**, not `devDependencies`.
  They are genuine runtime deps here. Don't move them back.
- The `Dockerfile` runs `pnpm deploy --prod --legacy` to produce a portable
  `node_modules` and copies it into the runner alongside `build/`. Don't reduce
  the runner to copying only `build/` — SSR will 500 with `ERR_MODULE_NOT_FOUND`
  on the first server-rendered page (client-side nav hides it because the client
  bundle inlines the dep).
- The image runs `server.js`, not `build/index.js`: it starts adapter-node's
  server and sets Node's `requestTimeout` from `REQUEST_TIMEOUT`
  (`request-timeout.js`, three hours by default). Node's own five minutes
  cut off session uploads with a 408, and adapter-node has no setting for it.
  `requestTimeoutMs` takes plain digits from 1 to a week and stops the server
  at startup on anything else, so the limit is raised, never turned off.

## Server env

Use `$env/dynamic/private` via `lib/server/env.ts`, guarded by the `building`
flag so assertions don't fire during `vite build`. Never import server env (or
`@rainbot/db`) into client-side code — DB access lives only in `+page.server.ts`,
`+server.ts`, and `hooks.server.ts`. Type-only imports are fine, and
`@rainbot/db/world-links` is the one runtime entry point built for the
browser (name matching and linking for world pages).

Required vars: `DATABASE_URL`, `DISCORD_APPLICATION_ID`, `DISCORD_CLIENT_SECRET`,
`SESSION_SECRET`, `SECRETS_KEY` (encrypts provider API keys), and `ORIGIN`
(SvelteKit needs it for CSRF/form-action origin checks in production).

Admin › Members (`/admin`) sets subscriptions and removes site admin
(`revokeAdmin` action; the rules live in `revokeAdmin` in `@rainbot/db`, and
`$lib/admin-members` words why the button is missing). Rows of members still
listed in `ADMIN_DISCORD_IDS` say their next sign-in makes them admin again,
and the page lists recent `admin_role_changes`.

AI providers and models are set under `/admin/ai`: providers
(`providers/[id]`, `new` to add), default models per job, and per-campaign
overrides (`campaigns/[campaignId]`). The page also lists provider outages
(`listAiOutages`), with the sessions each one holds per job from
`listAiSettingsWaits`, put under the provider that job goes to now
(`$lib/server/ai-outages`). API keys are write-only: the browser
only ever sees whether one is saved and its last four characters. Ask Libby
resolves its model per request with `resolveAiModel("chat", campaignId)` and
builds it with `languageModel` from `@rainbot/worker/ai`.
`AiModelPicker` sorts a provider's models by `modelFitsJob` (`$lib/ai-settings`,
a name-based guess: embedding, speech and image models aren't text models),
lists the unsuitable ones under "Probably won't work here", and only fills in a
model on its own when exactly one suits the job. A passing Test connection is
kept in memory on the server (`$lib/server/provider-tests`), keyed to the admin,
the provider and the exact kind, base URL and API key; saving those same
details within half an hour records the check as of when the test ran. Saving
a different kind, base URL or key without such a test clears the last check,
so the provider shows "Not tested"; other edits keep it. The browser never
vouches for a test.

The web service needs `S3_BUCKET_AUDIO` for manual ingestion and
`S3_BUCKET_ARTIFACT` to read transcript/detailed-record tabs and Ask Libby
context. It also writes world page avatars to `S3_BUCKET_ARTIFACT` and serves
them back through `/campaigns/[id]/avatars/[avatarId]`, so its credentials need
write access to that bucket.

## Billing

`$lib/server/billing/` holds DM subscriptions and sponsorships behind a small
`BillingProvider` interface (`provider.ts`); `paddle.ts` implements it over
Paddle Billing's REST API with fetch (no SDK) and verifies `Paddle-Signature`
itself. `index.ts` exports `billing`, null when the `PADDLE_*` variables are
unset (`config.ts` refuses half a configuration or mixed sandbox and live
credentials). `service.ts` holds the flows and takes the provider as an
argument, so tests pass a fake.

Checkout is Paddle's overlay: the `subscribe` action (`/run-a-game`) and the
sponsor page's action return a `ClientCheckout` (client token, price ids,
custom data Libby signs with the webhook secret so the webhook and return
pages can trust whose checkout it was), and `$lib/billing-checkout` loads
Paddle.js and opens it. On `checkout.completed` the page goes to
`/account?checkout=<txn>` or `?sponsored=<txn>`, which syncs at once; the
webhook does the same, and whichever is second changes nothing. "Manage
subscription" is a link to `/account/billing-portal`, which redirects to a
fresh Paddle customer portal session, so `form-action` stays `'self'`.
Only while billing is configured, `hooks.server.ts` adds Paddle.js's sources
to each page's policy (`allowPaddle` in `$lib/server/csp`: `script-src`
cdn.paddle.com; `style-src` its CDN stylesheet and one inline style hash;
`frame-src` buy.paddle.com and sandbox-buy.paddle.com); without Paddle the
policy names no third-party origin but Google Fonts. Prices show before tax with `TAX_NOTE`. Pages:
`/run-a-game`, `/account`, `/campaigns/[id]/sponsor`, the admin Members page
(give months, free access, audit trail) and `POST /billing/webhook`.
`CampaignStanding.svelte` shows the trial, or that new recaps wait, on the
campaign page.

Billing refuses no campaign (while it is on), upload or recording; only Ask
Libby checks it (`getCampaignDmState`, admins excepted). Pages that read it for
their words (home, campaign, Who's who) carry on when the read fails. A session whose AI work waits has
`waitingFor` `billing` (inactive) or `billing_queued` (active, not yet its
turn). `sessionState` gives it the phase `waiting`, labelled "Waiting" and not
"On hold": nothing is wrong, so it takes none of the amber. The words are in
`sessionWaitNotice`, neutral about who reads them, and `billingWaitLink` adds
the way to end the wait: subscribe or renew for the DM, sponsor for a player.
The world says it too (`world-empty.ts`): an empty one names the session whose
recap or world update waits, and one with pages gets a note above them
(`worldHoldNote`, from `getWorldProgress`' `billingHold`), each with that link.
Site admins also read why the DM's sessions wait (`whyDmWaits`) and where to
end it; a reason Libby doesn't know (null) is left out, never guessed.

## World wiki

- `/campaigns/[id]/world` lists pages by kind (quests as a board);
  `/campaigns/[id]/world/[slug]?asOf=<sessionId>` shows a page as it stood
  after that session. An old slug of a page renamed or merged away (`findWorldRedirect`)
  answers 308 with `cache-control: no-store` to the current slug, for the
  page and its `avatar` endpoint alike (`redirectWorldPage`): never cached,
  since undo turns the redirect around. `world/[slug]/avatar` answers GET
  with the picture the page shows.
- Session recaps link only the phrases the linking model stored for them
  (`getSessionRecapLinks`, `recapFieldLinker`); an unlinked recap shows no
  links. Page summaries and facts use strict name matching (`linkPageNames`).
  Running text uses
  `PageLink` (hover card on devices that hover); recap markdown is rendered
  through `linkMarkdown` + `LinkedMarkdown` instead of `{@html}` so names can
  become components.
- Ask Libby is one conversation per campaign, opened from the header on
  every campaign page (`AskLibby.svelte`, posting to `campaigns/[id]/chat`).
  It opens as a resizable pane beside the page, or full screen when the
  window can't fit the pane and a 360px page. The page column in
  `+layout.svelte` is a size container, so page layouts use `@container`
  width queries, not `@media`, and adapt to the room the pane leaves.
  Each request carries the page the person is on, so "this page" resolves,
  and the browser's time zone (falling back to the `tz` cookie, then UTC),
  so the session dates and times in Libby's prompt are the asker's own.
  The conversation is saved per person and campaign (`ask_libby_conversations`,
  newest 40 messages / 512 KB): the chat route saves the question before
  streaming and the whole exchange when the answer ends; the pane fetches it
  (`GET campaigns/[id]/chat`) the first time it opens, with where each
  restored proposal stands, so an applied card shows Applied/Undo and a
  cancelled or expired one is closed. The pane sends the conversation's id
  (`conversationId`) with each question; "Start a new conversation" sends
  `DELETE` with a new id it picked, so a save for the old one (the stopped
  answer's) is refused and never brings it back, and a tab still on the old
  one gets Libby's `conversationReplaced` reply. Saves merge with what other
  tabs stored, and Libby answers from the merged conversation. The route
  reads at most 32 MB of a request and a question of at most
  `ASK_LIBBY_MAX_QUESTION_CHARS`; past either, Libby says so
  (`conversationTooLong`, `questionTooLong`). The answer is saved also when
  the browser goes away mid-answer, without unfinished tool calls, and the
  model is never sent one (`ignoreIncompleteToolCalls`).
  Cancelling a card deletes its held proposal.
  The prompt, tools and campaign loading live in `@rainbot/worker/chat`,
  shared with the Discord bot; the route checks access and streams.
  Failures reach the pane only as Libby's own replies (`CHAT_REPLIES`): the
  route answers `{ code, message }` before streaming and a reply's text in a
  stream error, and the pane shows `chatReplyForError`, whose fallback covers
  anything else. Raw provider errors only go to the server log.
  Its tools read pages, session notes and transcripts, and `proposeChanges`
  previews a world edit without writing it, holding the edit server-side as a
  proposal for the person who asked (`proposeWorldEdit`). `WorldEditCard`
  shows the preview and applies it by posting only its `proposalId` to
  `campaigns/[id]/world/edits`, never the edit itself, so nobody can write
  changes or standing corrections Libby did not propose to them. A proposal
  applies once, only for the member it was made to, within a day. After a
  spelling fix is applied, the card shows the endpoint's `report`: what it
  changed, counted by place, and what still has the old spelling. Any member
  can ask for, apply and undo edits, including `remember` notes (capped at
  200 characters): asking Libby is the only way to edit the world, so this is
  by design.
- A world page's history offers Undo on the "Edit" line of the campaign's
  one edit that can still be undone (`getUndoableWorldEditId`: the newest
  edit that still stands, while no world update has written since). It posts
  to the same `world/edits/[editId]/undo` endpoint as the card, so the
  restore, the checks and who may undo (any member) are the same, and it
  outlives the chat card. Pages whose older edits can't be undone say why.
  Both go through `undoAndRefresh` (`$lib/world-history`): the endpoint
  names the pages the undo deleted (a split's new page) with the page each
  came from, so a reader on one goes there (or to the world index) instead
  of a 404, and a refused undo reloads too, so a stale Undo goes away.
- Avatars are cropped and resized in the browser (`AvatarUploader`), posted
  raw to `/campaigns/[id]/world/[slug]/avatar`, checked by magic bytes, and
  stored under a content-hash key. Any campaign member can change them.

## Notes

- Auth is a **stateless HMAC-signed session cookie** (`lib/server/session.ts`);
  there is no server-side session store.
- Theme is a cookie injected as `data-theme` on `<html>` in `hooks.server.ts` to
  avoid FOUC; the toggle sets the cookie client-side.
- Model-written markdown (recaps, detailed records, Ask Libby answers) is
  untrusted: its inputs include transcripts and member edits. Render it only
  through `$lib/markdown` (`renderMarkdown`, or `safeMarked` in
  `linked-markdown.ts`), which shows raw HTML as text and drops unsafe link
  and image URLs. Images load only from https or the site itself (what
  `img-src` allows); others show their alt text. Never pass `marked` output
  to `{@html}` directly.
- Every page is sent a Content-Security-Policy from `kit.csp` in
  `svelte.config.js` (nonce mode for SSR pages). Scripts, fetches and SSE are
  same-origin only; the only external origins are Google Fonts and, while
  billing is configured, Paddle.js (see Billing). Adding a new
  external origin, inline `<script>`, or `eval` needs a matching directive
  change. `hooks.client.ts` sets zod to `jitless` so it does not probe
  `new Function()` (which the policy refuses).
- Live transcript delivery reads `session_segments`; it does not depend on
  pg-boss tables or job events. Keep the queue private to producers and workers.
