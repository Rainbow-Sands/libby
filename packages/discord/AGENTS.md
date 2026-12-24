# @rainbot/discord — AGENTS.md

The Discord bot: slash commands, voice recording, and crash recovery. See the
root `AGENTS.md` for workspace-wide conventions.

## Layout

- `index.ts` — entrypoint: register commands, start the bot, recover sessions.
- `discord.ts` — client setup, command registry, interaction routing.
- `commands/` — one module per slash command.
- `session.ts` — voice join, per-activation recording, workflow signalling.
- `recording.ts` — in-memory `activeSessions` map (keyed by guildId).
- `recovery.ts` — rejoin/resume running sessions after a restart.
- `open-recording.ts` — opens the session of a `/start`, past earlier ones that
  are still closing.
- `audio-watch.ts` — notices that Libby hears nobody.
- `failed-start.ts` — closes the session of a `/start` that failed.
- `stop-outcome.ts` / `stop-report.ts` — what became of a stopped recording, and
  saying so in its notice.
- `unsaved-clips.ts` — retries clips that missed storage while the bot runs.
- `unused-clips.ts` — tells the database which clips are in `unusable/`.
- `recordings-dir.ts` — the folders recordings may be in: `RECORDINGS_DIR` and the fallback.
- `folder-choice.ts` — which of them takes a new recording.
- `disk.ts` — every file call in them, so that a disk that hangs can't stop the bot.
- `note-places.ts` — a session's notes, which may be in either folder.
- `recordings-check.ts` — says on the failures page when that folder is in trouble.
- `reminders.ts` — polls for upcoming sessions and posts reminders.
- `ask/` — answering questions in channels: `rules.ts` (pure trigger, campaign
  choice, conversation and message-splitting rules, unit tested) and
  `handler.ts` (the `messageCreate` handler).
- `env.ts` — asserts the Discord and S3-compatible storage configuration that
  recording needs. Anything else that is missing or invalid must not stop the bot: it is
  logged, and only the part that needs it is off (`ASK_LIBBY_WORKS`).
- `testing/fake-voice.ts` — test doubles for the voice connection and receiver,
  the ffmpeg clip encoder and the Opus decoder (see `session.test.ts`).

## Commands

A command module is `{ data: SlashCommandBuilder, handler, autocomplete? }`.
To add one:

1. Create `commands/<name>.ts`.
2. Add it to the `commands` object in `discord.ts`. **The object key must equal
   the command's name** — routing does `commands[interaction.commandName]`. For
   hyphenated names use a quoted key, e.g. `"add-player": addPlayer`.
3. Commands **re-register on every startup**, in the background until Discord takes
   them (`keepRegisteringCommands()`); no manual deploy step.

Routing runs every handler through `runCommand` (`interaction-errors.ts`): a
thrown error is logged and answered with a fallback reply (ephemeral, or an
edit of the deferred response) instead of crashing the bot. Other unhandled
rejections still exit the process so recovery runs on restart. Discord drops an interaction not answered within 3 seconds,
so a handler that does slow work first (like `/start`) calls `deferReply()` and
then answers with `editReply()`. `/stop` and the Stop button go through
`deferPrivately()` and stop even when that fails: Discord replays one sent during
a gateway outage too late to be answered if the gateway resumes its session, and
never delivers it after a new one.

Validation, permission and failure replies are ephemeral (`privately()` in
`commands/replies.ts`), so a mistyped command leaves nothing in the game
channel. Only state changes the table should see are public: recording
started/stopped, player added, recapper skipped. A deferred reply can't change
visibility, so `/start` and `/stop` defer ephemerally and post success with
`announce()` (a public follow-up that replaces the private reply). Of several /stops
for one recording, the first does that and the others are answered privately with a
link to it (`announceOnce`), in words nobody has to edit later. If Discord refuses the
first, the next one posts. What was announced is kept by session, never by server.

Campaign selection uses the shared `commands/autocomplete.ts` helper; DM-only
management commands use `commands/guard.ts` (`requireDmOfCampaign`), which
checks `canManageCampaign` from `@rainbot/db`: the campaign's DM or a site
admin, the same rule as the web app's campaign pages. When no
campaign matches, autocomplete offers one hint choice (`NO_CAMPAIGN_VALUE`)
pointing at `/link-campaign`; Discord still runs the command if it's picked, so
handlers answer that value (and any typed text that isn't a UUID) without a
database lookup. `/start` also takes a campaign's typed name, and none at all when
only one is linked (`commands/pick-campaign.ts`); otherwise it lists the choices
and never guesses. `/remove-player` suggests the picked campaign's players.

Who may start and stop recording is a campaign setting (`campaigns.recording_control`:
any campaign member, the default, or only the DM; whoever `canManageCampaign`
allows, the DM or a site admin, always can). The DM
or a site admin changes it on the web app's campaign settings page.
`commands/recording-control.ts` holds the one rule behind `/start`, `/stop` and
the notice's Stop recording button; it reads Libby's own records only, never
Discord server permissions. Refusals are private.
Stopping must work while the database is down, hangs or is slow: a recording
keeps the last record of who may stop it, read again every minute
(`rememberRecordingControl`), and `checkStopControl` goes by it when the database
hasn't answered within 3s. That only decides what the person is told: a slow
answer still counts, for them and for the record, so never put a short limit on
the read itself. `/start` and recovery (`checkRecordingControl`) wait for it. A
recording has one read under way at a time, which everyone shares.
Every request is noted in `stop-asked.json` before anything is waited for, Discord's
answer included, and taken back when the person may not stop it (`hold`). So a deploy or a crash
while it is checked doesn't forget it: recovery asks about them before it joins voice.
The write doesn't wait for a flush, which follows in the background: a slow disk must not
hold up the bot's only thread.
Someone the record doesn't allow is remembered, in memory and in
`stop-asked.json`, and checked as soon as the database answers (asked again 5s
after each try): the recording stops then if they may stop it, and otherwise the
request is forgotten. The reply promises that only when the disk took the note, since a
restart would forget it. Only the person who asked has seen that reply, so when
the recording stops later because of it, before or after a restart,
`postStopped` tells everyone in a new message, unless a `/stop` that waits for
recovery is about to.

`/start` posts a public notice (`recording-notice.ts`): an embed naming the
campaign, the voice channel and who started it when, with a Stop recording
button (`customId` `stop-recording:<sessionId>`, routed in `discord.ts` to
`commands/stop-button.ts`) and a Live transcript link ("Session page" when the session will wait for billing; once stopped, "Transcript", or "Session page" while it waits with nothing transcribed). Its message id is saved on
the processing run, and `closeRecordingNotice` edits it to "Recording stopped"
and how long the session lasted, with the button disabled whenever recording stops: in `releaseVoice`
for /stop, the button, an empty channel or a lost connection, and in recovery
(without a length) for a session a crash ended. The notice and `/stop`'s public
message first say Libby is saving the audio. Once the session is closed,
`readStopOutcome` reads from the database and the clips left on disk what
became of it, and both are edited to say that: a recap is only promised when
there will be one. `/stop` edits its message as an ordinary channel message once
the interaction's 15 minutes are over. When an edit that says the session failed,
or that nobody spoke, succeeded, `outcomeTold` takes back the worker's own
notice; otherwise that is posted as usual. If the database fails then, it goes on
trying in the background until the message says something else. It also takes back "no speech" when
only strangers were heard, when nobody can tell whose the clips were, and when
all of them were set aside, since that isn't what happened. "Nobody spoke" is only said by the
process that recorded the whole session, and only when every clip was empty.
Uploads that outlast the shutdown are tracked by session (`uploadsLeft`); once
they end, the outcome is read and told again. A recap that waits for billing is
worded by `readStopped`. At startup `finishStoppedNotices` finishes notices a
restart left at an interim text or still live (`/stop`'s own message isn't stored, so it
stays). A suspend for a deploy leaves the
notice live. A click on a stale notice gets a private "already stopped" and disables
the button if it was still live. While Libby is out of voice for more than a few
seconds, or recovery waits before it rejoins, its title says so (`showRecording`), and the button still ends the session.
How long a session lasted (`ActiveSession.lastedMs`) ends at the last moment Libby
recorded, so an outage at its end doesn't count. So does its end in Postgres, but
that is never before the start of a clip that may exist: after a restart it is no
earlier than when this process took over, as a clip nobody knows of may be on a missing disk (`endsAt` in `session.ts`). `stopped.json` has
both times when they differ, so recovery tells people how long she recorded.

Every command sets `setContexts(InteractionContextType.Guild)` and none sets
default member permissions: a DM usually doesn't manage the server, so the
DM-only commands (`/add-player`, `/remove-player`, `/link-campaign`,
`/reminder`) are visible to everyone and refuse other members in the handler
with a private reply ("Libby only lets the DM of <campaign> add players.").
`/link-campaign` stays the DM's own: it links only campaigns the caller runs. With none
to link, its reply and picker hint say how the caller can run a game, from
`getCampaignCreation` in `@rainbot/db` (the web app's rule; wording in
`commands/dm-access.ts`, which promises audio only for `AUDIO_KEEP_DAYS`, as do the
notes of `/start` and `/stop` about a recap that waits), so nobody is sent to a page that refuses them. Keep a new
command in `commands/registration.test.ts`.

## Session reminders

`/reminder` records the channel it was run in (`campaign_reminders`, one row per
campaign) and replies with a link to the web app's schedule page, where the DM
sets the weekly day, time and time zone plus the recap rotation. The scheduler
claims each occurrence with a conditional update before posting, so of several
bots one posts it. One that was claimed but not posted, or whose claim's answer was
lost, is tried again at every poll until the session starts. Discord may have
taken a try whose answer was lost, so a later try first looks for the reminder in
the channel's latest messages, and a nonce covers the first minutes. A
posted reminder is stored (`posted_session_at`) and never posted again, even when
somebody deletes it. After a restart, reminders claimed for a session still ahead
and not stored as posted are looked for the same way, by the bot's own message
with that session's time, and posted only when the channel shows that they are
missing. Campaigns are handled side by side, so a slow channel holds up only its own. An occurrence that
started while the bot was down is skipped rather than sent late. Claiming also
assigns recap duty, and `/skip-recapper` hands it to the next member in line. It
names whom it skips, and remembers them until someone was told, so running it
again after an error doesn't skip the next member too.

## Asking Libby in Discord

While Ask Libby is off (its settings are bad, or the Message Content intent is off),
she answers only that her reference desk is closed.

Libby answers in a channel only when a message mentions the bot user
(`<@id>`; not @everyone, @here, roles or her name in text) or uses Discord's
reply on one of her Ask Libby answers. Bots, herself included, are never
answered.

The handler records the Discord message id of every answer it sends
(`recordAskAnswers`, table `discord_ask_answers`), and a reply counts only
when the message it replies to is a recorded answer (`isAskAnswer`). So a
reply to anything else she posts (reminders, session links and failure
notices, voice notices, `/start` and `/stop` announcements, whatever is added
later) is not a question, and it holds across restarts. Her "Yes? Ask me
anything…" prompt is recorded too, since a reply to it is the question. Her
refusal and error notes (no campaign, several campaigns, members only, no
model, rate limit, "Something slipped…") are not. Ids are kept 30 days and
pruned whenever answers are recorded; after that, asking needs a mention. The
lookup runs only for a reply to Libby that doesn't mention her.
The answer comes from `answerCampaignQuestion` in `@rainbot/worker/chat`: the
web pane's prompt, the "Ask Libby" model (campaign override or default) and
its reading tools, without `proposeChanges`, since Discord can't show a fix for
review. The reply chain (up to 10 earlier messages) is the conversation.
Discord doesn't say where anyone is and a channel has many readers, so the
prompt gives session times as Discord timestamps (`<t:seconds:f>`) for Libby
to copy, which Discord shows in each reader's own zone. Before sending,
`tidyDiscordTimestamps` unwraps a timestamp put in code formatting and turns
one that isn't a session's start (made up or changed) into a plain UTC date.

- The campaign is the guild's linked one; with several, the one whose
  `/reminder` channel is this channel (or the thread's parent), then the only
  one the asker belongs to. Otherwise Libby says she can't tell.
- Like the web app, only campaign members and admins get answers, and not
  while its DM has no active billing (`getCampaignDmState`: subscription,
  credit or trial ran out).
- **Billing never refuses, stops or delays a recording.** `/start` reads it
  only once Libby is recording, time-limited and caught (`readStartNote` in
  `commands/dm-access.ts`), to add a line to the public notice: the recap
  waits for an active subscription, with the campaign page's link, or how many free sessions
  are left. The stopped notice and `/stop` say the same for a session that
  waits (`readStopped`, which asks whether it would
  wait, since its last clips may still be uploading). These messages are public, so they never name
  whose subscription is inactive, or say why.
- Replies use `allowedMentions: { parse: [] }`, show typing while the model
  works, and are split under 2000 characters (at most four messages).

## Recording

- Gateway intents: `Guilds` and `GuildVoiceStates` (voice state cache is how we
  find the caller's channel and resolve usernames), plus `GuildMessages` and
  the privileged `MessageContent` for answering questions. Without the latter Discord
  refuses the login, and the bot logs in again without it, with Ask Libby off.
- Each voice activation becomes one ogg/opus clip via **ffmpeg** and is uploaded
  to S3-compatible object storage. Recording starts in the receiver's "start"
  handler, which runs on the user's first packet before that packet reaches
  subscribers, so subscribe synchronously there: any `await` before
  `receiver.subscribe` loses the start of what was said. The clip is registered
  in Postgres alongside the recording (`clip-registration.ts`), retrying with
  backoff for as long as the session records, so a database blip costs no
  audio. Until it is registered, a sidecar (`clips/<id>.json`, `clip-files.ts`)
  says whose clip it is. The database's answer that the session no longer
  records (`SessionNotRecordingError`) ends the session here at once; the clip
  keeps its file and sidecar for `saveUnsavedClips` to decide on.
- Marking an upload ready enqueues its pg-boss transcription job in the same
  transaction, so the worker can transcribe while the session is still active.
- Session shutdown first stops new activations, takes in what every clip has
  received and leaves voice, all at once. Then it finalizes all active
  decoder/ffmpeg pipelines before closing the durable session. The
  close transition and transcription barrier then enqueue post-session work
  when every activation is terminal. Keep this ordering so speech in progress
  during `/stop` or auto-end is retained. Clips stop taking audio the moment
  shutdown starts (`stopListening`), before any database call. A clip still
  finalizing 30s after shutdown starts is aborted (ffmpeg is killed and what
  it wrote is saved), so one stuck clip can't keep the session open.
- A clip whose encoder fails is saved with whatever it has,
  and only discarded when it holds no usable audio. If its speaker is still
  talking, their next packet starts a new clip (`resumeSpeaker`), since
  Discord sends no "start" until they pause. The clip is never opened before
  that packet: its timestamp would be wrong, and it would stay open if they
  had finished. Repeated encoder failures, a failed start included, wait up to
  5s between clips (`clip-restarts.ts`), so a full disk doesn't start an ffmpeg
  per packet.
- The receiver destroys a speaker's stream over one packet it can't decrypt.
  The clip subscribes again and goes on, and only ends once no packet could be
  read for 2s. These errors are logged at most every 5s per speaker
  (`stream-error-log.ts`).
- Someone who keeps talking gets a new clip at their first pause (over 100ms)
  after 5 minutes, or after 10 minutes without one. The old clip hands its
  receive stream to the new one synchronously (`handOver`), so every packet
  lands in exactly one of them. The new encoder starts first; if it can't, the
  old clip goes on and the split is tried again 30s later.
- Every ending except a shutdown of the bot first writes `stopped.json` into the
  session's directory (`stop-mark.ts`): `{"stoppedAt": "<ISO time>"}`, or null when
  the time isn't known. The write is synchronous, so the note is there before
  anyone is told that the recording ended. It is flushed to the disk in the
  background, so a slow disk doesn't hold up leaving voice, and written again on
  every later try to close the session, in case the disk refused it. `recordingHadEnded` is the one check
  before joining voice for an earlier session, whichever note says it (also the
  one of a `/start` that failed, which counts for its own run only): recovery
  closes such a session whatever its row says, with the time in the note.
  `"unexplained": true` means nobody has been told why yet.
  While the disk can't read a note, Libby doesn't join; recovery tries again for as
  long as the six hours run.
- While recovery hasn't got to a server's sessions, a removal from voice writes
  `stopped.json` for all of them. `/stop` and the button write `stop-asked.json`
  (`{"userIds": [...]}`) instead, because only the database knows whether those
  people may stop the recording. Recovery asks that before it joins. Both notes
  are removed once the session is closed in the database, and `stop-asked.json`
  also when it is resumed. Sessions known to be closed (`closedSessions`) get
  neither, as each note is a wait for the disk.
- Shutdown (`session-end.ts`) retries its database transitions with backoff
  (about 15s, or up to 2 minutes when the database never answers: a call that
  hangs is given up on after 5s, or 15s for the last step, and still counts if
  it goes through later, however slow the database is). If they still fail, the
  session's row stays `recording`/`closing`. A failed shutdown isn't cached: `unsaved-clips.ts` retries
  every one still registered (`addUnfinishedShutdown`) every 5 minutes, and so
  does `/stop`, which tells the user when it still can't save. A retry only
  saves, it never joins voice. Startup recovery finishes what a restart cut
  short.
- `/start` is refused only while Libby records in the server (`getActiveSession`,
  and `sessions_recording_guild_unique`, which leaves out `closing` rows). An
  earlier session finishes closing in the background, for as long as it takes, so
  several sessions of a guild can be open at once: go by session id, never by
  guild, for anything that isn't about the live one. A row still `recording` that
  nothing records (its stop didn't reach the database, its `/start` failed, or
  recovery can't get back to it) is moved to `closing` by the new `/start`
  (`open-recording.ts`), and whoever was closing it carries on. Recovery then
  doesn't rejoin voice for it (`getTakenOver`), and says that nothing records
  if that `/start` failed after all. The old notice is closed at the takeover. A
  session that beat since this process started, and lately, is another process's
  and never taken over (`isRecordedElsewhere`). A `/start` whose database
  connection went silent keeps the next one waiting for 5s, and never
  attaches after that. With a slow database the next one waits longer, for 40 of
  its answers, and none goes ahead of a `/start` that went ahead itself: people who
  try again must not keep cutting off each other. What counts between `/start` and
  `/stop` is which command was given first. A `/stop` given before a `/start` never ends
  that recording, however long it waits (`wasStartedHere`), and its answers don't say
  that nothing is recorded, or to run `/stop` again to retry. One given after it, by
  someone who may stop it, keeps it from recording, also when it ends another recording
  (`start-attempt.ts`). After a restart `/start` still
  waits up to 30s for a session that may be resumed (`tryResumeNow`), but not for
  ones only being closed, and recovery resumes before it closes.
- While the database is away (`isDatabaseUnreachable`), `/start` tries again until 2
  minutes after the command, with the same session and run ids
  (`start-attempt.ts`), or new ones once another `/start` took over that session; a query that never answers counts against the same 2
  minutes. It says privately that nothing is recorded yet, and again when it gives
  up. It writes `failed-start.json` before the insert, and the session removes it once
  Libby is in voice, so a restart in between never resumes the session. Until Libby
  records, a `/stop` by someone who may stop it, a removal (also from the
  recording of another `/start`), or a moment with nobody in the voice channel ends the
  attempt. As long as the database never said who may, a
  `/stop` by anyone does while it is away. `StartAttempt.check()` is the
  gate: it is asked in the same tick as `attachRecordingSession`.
- Before it opens a session, `/start` checks that Libby may see and join the voice
  channel and that there is room (`whyNotJoinable`). It never refuses what might
  work: it skips the check when her permissions aren't known or the gateway is
  down.
- `/start` records in `RECORDINGS_DIR` as long as a real write there works, tried a few
  times (`pickRecordingsDir`), else in the fallback folder, which a new container loses. A disk that takes the
  file but is slow to flush it never refuses a `/start`: only a quicker fallback goes before it. A
  session's clips stay in the folder it began in. Whatever looks for sessions, clips or
  notes looks in every one of `recordingsDirs()`. When a session's own disk refuses
  `stopped.json`, `stop-asked.json`, `failed-start.json` or `removed-clips.json`, the note goes to the same
  place in the other folder, and a note in either counts (`note-places.ts`). Only the session's own folder may
  hold things up: when just the other one can't be read, it has no note, unless this process wrote one there
  or the own folder takes none. `stopped.json` and the two lists about strangers' clips are copied into the own folder as
  soon as that takes them again (`comesHome`), as only this process knows where they went. Only a timer does that
  (`keepBringingNotesHome`), after a look at the disks and with a flush, so that it never stops the bot.
  `checkRecordingsFolder` keeps the entry on the failures page until no clip waits in the
  fallback folder any more, and never takes it away because a check failed to run.
- Never import `node:fs` for anything in a recordings folder: use `disk.ts`, also through
  `saveClip` for what the worker package does with a clip. It looks at each folder every 10 seconds. While a look has
  had no answer for 2 seconds, every call there fails at once, so a disk that hangs reads like one that fails to say.
  `/start` looks too, before it goes on, when its test file wasn't written and flushed within 5 seconds.
  Only the look may decide that, never a call that writes something out: on a slow disk a flush can take a minute while all
  else works, and refusing that would lose clips. Flushes have a place of their own beside the few other calls at once.
- A sidecar that the disk refuses is kept in memory (`unwritten` in `clip-files.ts`), counts like one on the disk
  and is written once the disk takes it. A clip that couldn't be read when it ended is saved once it can (`saveLater`).
- Nobody is told that Libby records before she is in voice. The session is active
  from `attachRecordingSession` on, with `inVoice` false until the supervisor's
  `onJoined`, which also sets `startedAt` (the next heartbeat saves it). `/start` waits for `joined`
  (`untilInVoice`): after 10 seconds it tells the person that she is still trying,
  after 2 minutes the channel. Until then an empty voice channel ends the
  session at once, without the grace period, `/stop` and a removal end it as always, and `joined` says why.
  Such a session is taken away (`closeNeverStarted`, `removeEmptyRecording`), so
  there is no empty one on the web app and no "nobody spoke". `failed-start.json`
  says `"underway": true` meanwhile: after a restart, recovery doesn't join, and
  tells the channel that nothing was recorded.
- Libby in voice without getting audio shows nowhere else, so `audio-watch.ts` looks
  every 10 seconds. While someone unmuted is there and no packet could be read from
  anybody for 5 minutes (15 once she heard someone on this connection), she asks Discord
  to join the channel she is in (`reconnect` in `voice-connection.ts`), once until she
  hears somebody. Never drop the connection for that: it may work, with a table that
  is only quiet, and nothing promises that Discord answers with a new voice server.
  When it does, @discordjs/voice replaces the connection by itself. Nobody is told,
  unless she isn't back after 15 seconds: then it is a lost connection like any other. After 2 more minutes
  she posts that she hears nobody, which a quiet table reads too: it must not claim a
  fault. The watch goes by `isRecording()`, never by `mayRecord()`, which can end a wait
  for people. So it does nothing before she is in voice, during such a wait or while it
  is checked who is there, nor for 2 minutes after a new gateway session. A server-deafened Libby says so at once.
- No failed Discord reply keeps `/start` from recording. What a session has to say
  goes to the channel `/start` was run in, then to the voice channel's chat when
  that one refuses it, then in a DM to whoever ran `/start`.
- When `/start` fails after it began to open the session, `closeFailedStart`
  closes that session by the ids `/start` made itself, since the insert may
  have been saved though its answer was lost. It registers with
  `addUnfinishedShutdown` like a failed shutdown, and the next `/start` in the
  server tries it again, without waiting for it. A session that isn't in the database is looked for
  again for 20 minutes, as a commit can arrive late. A note in the session's
  directory (`failed-start.json`, naming the run) makes recovery end the
  session instead of resuming it. Two `/start`s at the same moment have their turn
  one after the other. Once
  Libby records, `/start` must not throw: people would be told it failed.
- Nobody may be recorded without anyone being told (`start-notice.ts`). When
  `/start`'s public answer can't be posted, the notice goes to the channel
  itself, tried until Discord takes it. When that channel refuses it (a 403 or
  404, or it can't be found), it goes to the voice channel's own chat, which
  then also gets the session's later messages (`notification_channel_id`).
  When both refuse, Libby records on if the person who ran `/start` got the
  private answer, and logs that (`startedReply`: nobody can update that answer
  later, so it says when Libby started, never that she is recording, and then
  asks them to tell the players); otherwise she ends the recording, which is
  processed like any other. After posting, she checks whether the recording
  ended meanwhile, from the session `/start` began (reading billing can take
  seconds, and by then it may be gone), and closes the notice. Where the notice
  is gets saved however many tries that takes: without it no one can edit it.
- Shutdown and recovery wait for uploads only until no clip has been saved for
  90s, and 5 minutes in all (`save-limit.ts`), so storage that hangs can't hold
  the session `closing` or keep recovery out of voice. Every clip still gets
  its try in the background, four at a time: one that stays `recording` holds
  the transcript until it is saved (it joins the transcription) or fails (a
  gap, its file kept).
- ffmpeg's stderr must always be read (`clip-encoder.ts`). An unread pipe fills
  on a long clip and ffmpeg then blocks forever.
- ffmpeg writes a clip to disk as it is encoded, 0.2s at a time
  (`-flush_packets 1 -page_duration 200000`), so recovery can save clips a
  crash cut off, all but about the last 0.4s. Without the first flag a clip's
  first half minute or so exists only in ffmpeg's memory. The tests for this
  need ffmpeg and ffprobe: they are skipped where those are missing, except in
  CI, where they fail.
- Discord stops sending packets while a speaker is quiet, and a clip only ends
  after 2s without packets. `OpusGapFiller` (`gap-filler.ts`) inserts Opus
  silence packets when a clip falls more than 200ms behind the real clock, so
  Whisper's in-clip offsets line up with real time and the transcript keeps
  other speakers' replies in order. Don't pipe the receiver straight into the
  decoder.
- Bots in the voice channel (music bots) are never recorded.
- `superviseVoiceConnection` (`voice-connection.ts`) keeps a recording's voice
  connection alive: when it leaves Ready it gives @discordjs/voice 5s to
  reconnect by itself, then posts a warning to the session's notification
  channel and rejoins for as long as the session is open, with a backoff
  capped at 30s. It never gives up by itself: a session people are playing
  can't be recorded again. While the gateway is down (`gateway.ts`) it only
  waits for it. Before each rejoin it checks that the channel still exists and
  that the session is still open in Postgres. If someone disconnected the bot
  from the channel or deleted it, or the connection is destroyed by something
  else, the session ends through the normal shutdown. A removal is remembered
  for the connection (`joinRecordingVoiceChannel`), so a rejoin already on its
  way can't bring a removed bot back to recording. A recording that takes over while
  Discord still owes an answer to the last one's request to join hears that answer and her own
  leave as if they were its own (`ownLeaves`). It then records nobody and doesn't ask to
  join until Discord puts her in a channel again; if it doesn't within 5s, all
  of them after a gateway outage, or the new recording has asked twice already, it was a removal.
  Discord most likely answers in that order but doesn't promise it; in another one the recording ends.
  Until she is in voice she asks a second time only once the old answers are in or 5s have
  passed. Once her own leave was heard, `join()`, after which people are told that she
  records, waits until Discord has put her back. When
  5s pass before she was ever in voice, she only says that she couldn't get in
  (`NO_ANSWER_REASON`), as nobody may have disconnected her. One removal goes unnoticed:
  one that Discord handles before her own leave from the last recording, when a new one has
  been asked for already. That leave then changes nothing, so she hears the same as without
  a removal, and records. A removal after she was let in for the new recording ends it. A removal
  during a gateway outage is heard only if the gateway resumes its session.
  Even a drop of seconds can start a new session instead, which lists who is in
  voice but not what was missed (`watchGatewaySessions`). If the server isn't
  listed, the bot was removed from it and the session ends; it also ends if the
  bot lost View Channel or Connect. So after an outage of 2 minutes or more, or
  a new gateway session, the bot records only once someone who was in the channel
  during the session, speaking or not, is there
  (`session-company.ts`): it waits outside an empty channel, also when others come into it,
  and ends the session if only other people are there. An outage of 6 hours ends
  it too. `mayRecord()` is the gate: ask it before recording anyone. When it
  lets recording go on, everyone already talking gets a clip from their next
  packet (`resumeSpeaker`), since the receiver doesn't announce them again.
  Splits and clips that follow a failed one start from timers, so they ask too.
  Clips still open when it stops letting recording go on end there
  (`onUnconfirmed`), as nothing asks again within a clip.
  Voice can come back before the gateway does, and the bot then records
  without seeing who comes. If the check then finds only other people, the clips
  begun since shortly before the loss by people the session never met are
  removed from disk, with their sidecars, and from Postgres and storage
  (`unseen-clips.ts`, `removeAudioSegments`); all other clips stay. A clip that
  began before the last of the session's people was done talking stays too, since
  a newcomer heard along with the group was probably part of it. That order never comes from the clock. A list beside the
  clips (`removed-clips.ts`) names them until they are gone, so that nothing saves
  or registers them. Recovery and the passes of `unsaved-clips.ts` finish the
  removal after a crash, and recovery then ends the session instead of resuming it.
  A list whose content is damaged ends it too (one the disk fails to read is
  tried again: an error is never a reason to discard, delete or move a clip). Then only clips of people who were in the
  session (`session-people.json`, written with the list) are saved. The others
  leave the session, and those still on disk are kept in `unusable/`, where one
  that can't be moved yet stays untouched with the list; without that
  file either, clips stored already stay. The same goes for a
  session that ends on an empty channel before anyone could be checked. The one
  exception is a bot still listed in the same channel whose voice connection
  never dropped: it carries on without a check or a message. It asks to join that
  channel again so that its place in voice belongs to the new session
  (`renewVoiceState`). Until that is answered, for at most a minute, a voice
  state without a channel may be Discord dropping the old session and counts as
  an outage; at any other time it is a removal.
  For 2 minutes after a new gateway session a voice drop still starts the check,
  so until then being in the channel makes someone part of the session only
  together with someone who already is (`company.doubt`). Whoever is there when
  they are over is admitted then.
  All these waits go by `performance.now()`: the clock may be set at any time, and
  must never decide who is recorded. How long an outage was also counts the computer's
  sleep (`time-passed.ts`). Only a time that is saved or shown, or comes
  from an earlier process, is a `Date`.
  @discordjs/voice asks to join again whenever a voice connection closes; the
  adapter lets it do so once in 30s, so that a voice server refusing
  connections can't use up what the shard may send.
  When it records again after a warning or a long outage it says so at once
  with how to stop it (after a new gateway session also that a `/stop` or
  disconnect meanwhile went unseen), and retries the message until Discord takes
  it, also after another outage
  (`post-retry.ts`), as it does for the notice that a lost connection ended the
  session. A session that ends while the gateway is down can't tell Discord to
  take the bot out of voice, so `leaveForgottenChannels` leaves once the gateway
  is back. The people of the session are kept in memory; after a
  restart they are everyone the session has a clip of and the campaign's members
  (`getSessionPeople`, and `listSidecarSpeakers` for clips not in Postgres yet;
  while one of those can't be read, no clip is removed, and it is asked again
  every 30 seconds, also while recording). Someone who only has clips from before
  Libby could check who they were isn't one of them: `stranger-clips.json`
  (`stranger-clips.ts`) names those clips until the check has passed, and while the
  disk can't read it nobody counts for having a clip: with only such people there recovery
  waits, as for a clip that doesn't say whose it is. The note also names the guests who were in the channel (not the campaign's
  members, past ones included), who count as the session's people, and the clips that go
  if only strangers are found (`ofStrangers`). Recovery removes those when it finds only
  strangers within 2 minutes of the last process, measured by the computer's uptime
  (the clock can only make it longer); otherwise they stay. So does a clip that began before
  the last clip of one of the session's people, whatever the note says, since the disk may
  have refused a newer one (`listStrangersClips`). While the campaign's members can't
  be read, the guests noted before stay and no clip may go, and an old note that names
  a clip which stays by now is deleted when the disk takes no new one. The message after a restart names the campaign, and is
  posted once in a crash loop: a file beside the clips (`restart-note.ts`)
  remembers it until the bot has stayed up for 5 minutes, or has said that nothing
  is being recorded. It is still repeated
  after a warning or a new gateway session since that restart.
  The empty-channel auto-end (`voice-channel-watch.ts`) follows the bot when it
  is moved to another channel. It waits a grace period (15 minutes,
  `EMPTY_CHANNEL_GRACE_SECONDS`) after the last human leaves, posting a notice
  to the session's notification channel.
  Meanwhile nobody is recorded (`awaitPeople`) until someone from the session is back:
  a member of the campaign (the last list read, asked again before anyone is turned
  away), or anyone who was in the channel while she recorded. The same rule decides
  after a long outage. Others don't stop the wait, and are told once per wait that she
  isn't recording them, in the voice channel's own chat, or where `/start` was run if
  that refuses messages. Those who were there, silent, while
  she still recorded are told that she has stopped recording them. When she records again, that is said in both places.
  Whoever came during a wait becomes part of the session only by being recorded
  (`noteOutsiders`). `waiting.json` beside the clips (`waiting-note.ts`) says since when
  she waits and where the others were told, so that recovery goes on waiting with only
  others there. Someone from the session who is heard though Discord shows nobody
  is recorded, and counts as back until a minute after they were last heard (`heardFrom`).
  While she certainly waits (`isWaiting`: nobody unknown who may be the session's),
  `/start` isn't refused. For the same campaign (`carryOn`) it goes on with the session:
  whoever used it becomes one of its people, she comes to their voice channel, and
  the wait begins anew without changing since when. Others are still not recorded until
  that person is there or heard. While voice doesn't connect, she goes on trying their channel
  (`wantedNow`). For another campaign (`makeWay`) the waiting session ends as with
  `/stop`, within the turn of `openRecording`, and the new one doesn't wait for it to be saved.
  That is only done once the database said who may start the new one and `whyNotJoinable`
  finds nothing, so an outage or a channel she can't join leaves the waiting session alone.
  Going on with it (`carryOn`) comes before that check and has its own answers. Going on with the waiting one doesn't need the database when its
  suggestion was picked (`findWaiting`). A `/start` that still waits for the
  database looks at what Libby records on every try.
  When she changes channels, Discord usually says so before her voice connection changes, which
  still carries the channel she left. So nobody whom Discord shows in another channel is
  recorded (`isElsewhere`), except while the gateway is down, as that may be out of date.
  Until the connection has changed (its `networking`, not its status), whoever is heard and
  isn't shown in her channel is still in the old one, whatever the gateway does. That ends
  after a minute, and doesn't begin when the connection changed within the second before.
  A grace period that runs out while the gateway is down ends nothing; once the
  gateway is back an empty channel gets a new one. A session that ends while the
  channel is empty, `/stop` included, ended when it emptied (`emptySince`): that is
  the length people are told and `sessions.ended_at`, and what
  `stopped.json` says. It is never before the start of a clip.
  Every way of ending stops the watch, which clears the timer. The channel is
  also checked once on attach, so a session resumed into an empty channel
  still ends.
- While a recording is attached and its voice connection is Ready, and for an
  hour after it was lost (`AWAY_BEAT_LIMIT_MS`), the bot
  beats once a minute (`recording-heartbeat.ts`, `recordRecordingHeartbeat`
  in `@rainbot/db`), which with the clips it registers tells a long session
  from a lost one (`stalledRecordingSql`). So a bot that can't get back into
  voice reads as stalled after that hour plus `RECORDING_STALL_MINUTES`, while
  it keeps trying; its first beat back clears it. Each beat also says since when
  nothing is recorded, if so (`voice.awaySince()`), and one goes out at once when
  that changes, so the pages say "Not recording". Recovery counts its six hours from there, so
  that restarts on the way back don't start them again. Every way of ending or suspending
  stops it (`stopListening`). A failed beat is logged and
  sent again after a few seconds, and one that was given up on but lands late is
  followed by another, so that the newest word on voice stays; a beat answered false (the session was closed elsewhere, such as
  "Stop and process what was saved" on `/admin/failures` while the bot was
  away) ends the bot's side through the normal shutdown.
- The transcript speaker label is the **account username** resolved from the
  guild member cache (`session.ts`), falling back to the user id. It is joined to
  campaign members by `userId` downstream, so keep the id flowing through.

## State & recovery

On SIGTERM/SIGINT (`index.ts` → `createProcessShutdown` in
`session-shutdown.ts`) each session's `suspend()` stops taking new clips,
finalizes and uploads the ones in progress (without the abort that discards a
clip), and leaves voice, but does **not** close the session: recovery rejoins
it after the restart, so a deploy doesn't end the players' session. Clips are
written under `RECORDINGS_DIR` (`recordings-dir.ts`), a volume in Compose, so
one not saved before the exit is uploaded by recovery. Sessions attached during
the shutdown are suspended too, and a `/stop` during it marks the session
closing so recovery finishes it instead of resuming it. A session already
being ended is waited for as well (`getEndings`).

When Discord closes the gateway connection with a code discord.js doesn't reconnect
after (4004, 4010 to 4014, such as an intent switched off or a new token), the bot
would stay up without hearing or recording anyone. `watchGatewayGone` (`gateway.ts`)
then logs why and shuts down the same way, but exits with 1, so that Docker restarts
it and recovery resumes the sessions. It has to hear of it before discord.js destroys
the voice connections, which would end them. It does the same when Discord answers
heartbeats but not the request to resume the session, for 3 minutes without any
event (`RESUME_LIMIT_POLLS`): discord.js waits for that without a limit, and has no public way to
connect anew. The next process logs in anew instead of resuming. Any other loss of the
connection is one discord.js recovers from, and never exits the process.

On startup, `recoverSessions()` queries Postgres for recording/closing sessions,
repairs clips interrupted by a crash, and either rejoins the voice channel or
finishes shutdown. It rejoins the channel the bot was last in (a move is saved
at once, without a heartbeat; one Discord still shows her in goes before it) under the rules for a new gateway session: only if one of the
session's people is there, or into an empty channel, where the normal grace
period applies and the first to come is checked. If she was waiting for them already
(`waiting.json`), she goes back whoever is there, and waits on. The channel is only told that
everyone left once somebody has been there again. The return message is posted.
The bot rejoins first and the session then saves the clips the last process left
in the background (`resumed` in `attachRecordingSession`). It passes
`saveUnsavedClips` every clip it began itself, a set that grows while the saving
runs, so a clip in progress is never uploaded or discarded as an old one. Guilds
are recovered at the same time. A session whose last heartbeat and last clip are
both six hours old, or with only other people in the channel, is ended with what
it has. While a clip on disk doesn't say yet whose it is, other people may be the
session's: nobody is recorded, and it is asked again for the usual 13 minutes,
by recovery and, once the bot is back in voice, by the session
(`session-people.ts`). After about a minute the channel is told (`unsureMessage`), and
someone who comes into it is looked up at once. If the wait runs out, the session
ends as one that couldn't be resumed. A guild that is unavailable at startup, or listed only later, has its
turn on `GuildAvailable`/`GuildCreate`; every guild has one turn per process. A
`/stop` in an unavailable guild is remembered until then.
Recovery never throws: a session whose
recovery fails is retried in the background every 30 seconds for about 13
minutes, then its run is marked failed (`failProcessingRun`) so the next startup doesn't
crash-loop on it; the other sessions and guilds recover meanwhile. A guild
whose sessions can't be listed is listed again on the same schedule and then
recovered as usual. A try that fails because the database is unreachable
(`isDatabaseUnreachable`), or there but in trouble whatever is asked of it, such as a missing table or
a full disk (`isDatabaseTrouble`), doesn't count towards the 13 minutes: recovery goes on
every 30 seconds until the database works again (for six hours of such trouble in all, as it may never end; time in which it was away or fine isn't counted), and the six hours then decide whether the session is
resumed. The bot starts without a database too, so that a `/stop` meanwhile is
remembered. When a session can't be marked failed either, or its guild can't be listed
for another reason, it (or the guild's sessions from before the startup, never
one `/start` began in this process: `noteStartedHere`) is
registered with `addUnfinishedShutdown` and closed, not rejoined, once the
database is back. Such a session, and one whose own shutdown keeps
failing, is marked failed only after three passes failed on the session itself
(`shutdown-failures.ts`): an unreachable database never counts, and one in trouble
only after six hours of that in all. The registered function says what it did, and `/stop` words its reply by
that.

`/start`, `/stop` and the Stop button don't wait for the next try: they start it
at once (`tryRecoveryNow`), wait up to 30 seconds for it, and answer by how it
went. Of several `/stop`s that waited for the same recording, one tells everyone. Such a try is an extra one and never brings giving up any nearer. After 3
seconds they say that Libby is checking (`sayWhileWaiting`), and the result
replaces that. When recovery resumed the recording because the person may not
stop it, the refusal first says that it is still open.

A try reads once who may stop the recording, for everyone who asked. Someone who
asked after that read began, and whom it doesn't allow, may have been given a role
since: the resumed session asks again for them (`askedLate`).

Until a guild is recovered, `pending-recovery.ts` remembers, in memory, who
asked Libby to stop (`/stop` or the Stop button) and whether someone removed her
from voice. When Discord still showed her in voice as a new gateway session
began, a leave in that session's first minute is Discord clearing the old entry,
not a removal; that minute is granted once. Muting or moving her there doesn't
end it, as the voice state keeps its session id; joining anew does. A live recording goes by the same
rule (`old-voice-place.ts`). Right before rejoining,
recovery reads the session's row again, and leaves it alone if it no longer
records under the same run. It closes the session instead if she was removed,
any of them may stop it (`checkRecordingControl`), or the guild has a newer
recording. When she ends a recording because of the restart
while people are still in its voice channel, `recovery-notice.ts` tells them in
the channel `/start` was run in, unless someone asked for the stop. When a note
of a stop stayed unreadable, someone may have stopped it before the restart, so
the message then only says that she isn't recording any more.

A session
that can't be reattached to voice is ended instead of retried in voice. Segment IDs must remain globally unique so a restarted bot
cannot overwrite clips from the previous process.

A clip's local file is the only copy of its audio until its segment is `ready`.
Uploads retry with backoff for about a minute; a clip that still fails keeps
its file, and both shutdown and recovery retry such clips
(`clip-files.ts: saveUnsavedClips`) before closing the session. After that,
`unsaved-clips.ts` tries the clips of closed sessions once every 5 minutes while
the bot runs, in a new order each time, and ends the pass (`RetryPass`) after 5
failures in a row, when storage hangs, or on SIGTERM. For a session that failed only because no clip had reached
storage, it then starts the transcription itself, once, when no clip is left on
disk (`startLateClipTranscription`); any other late clip waits for an admin's
"Transcribe N failed clips". `busyClips` names every clip this process is recording, encoding
or uploading, and nothing else touches those. Cleanup only
deletes clips whose segment is `ready` or `discarded`, and keeps the session
directory while any `recording` or `failed` clip, or one with a sidecar and no
segment, remains. `saveUnsavedClips` first registers clips that still have a
sidecar (`registerLateSegments`, one statement for all of them, or one each
when Postgres rejects one's details), then saves them like the rest. One
refused because its session was deleted, or because an admin stopped the session
before the clip began, is deleted. One that seems to begin after the bot itself ended the
recording is saved: it takes no clip after that, so its clock was set. A clip that Postgres
refuses within a second of its start, because another bot or the failures page closed the
session, began after that end: the bot notes it like a stranger's (`noteRemovedClips`) and
deletes it (`begunTooLate` in `session.ts`), unless it is ending the session itself. One that may hold speech from the
session is never noted and is left to `registerLateSegments`: one refused later, after an outage, may have begun
before the end, and a session that isn't in the database at all (`SessionNotRecordingError.ended` is false) may
only be missing from the wrong one. When they can't be registered, or the disk can't list the clips, it rejects, and shutdown and recovery
leave the session open and try again: closing it would make the transcript
without them. A clip nothing identifies
(no segment and no readable sidecar), or that Postgres rejects, moves to
`unusable/` in the session directory: its audio is kept, and holds nothing up.
Which clips are there is saved for the failures page and the session page
(`unused-clips.ts`) when recovery clears closed sessions and in every pass of
`unsaved-clips.ts`, before either removes a directory. A folder the disk can't
read, or a missing session directory, leaves the last count as it is. So does an
empty one while the session's disk is missing (`findRecordingsDisk`); clips found then
are added to the count.
Strangers' clips the disk refuses to delete (`refusedRemovals`) are saved for the failures
page after every pass (`undeleted-clips.ts`), until nothing of them is left. An entry
stays as it is while the session's disk is missing or can't be read.
A file that can't be read, moved or deleted is logged and never stops the
other clips or the session, except while clips are being removed: if the disk
can't read that list (`removed-clips.json`) nothing is saved or closed, and with
a damaged list neither while a clip's sidecar can't be read or a clip that is
stored already can't be moved. Before any clip is uploaded, `completeAudioSegment`
asks when an admin stopped the session (`getRecordingStoppedAt`) and cuts off
what came later, since the bot may have recorded on until it next reached the
database; a clip that can't be cut (a full disk) is not uploaded, and tried again later. The
cut (`clip-cut.ts` in `@rainbot/worker`) works on the file's Ogg pages, so all
that can be read of a damaged clip is kept, each page at its own time, also
when its header pages are damaged. Pages of another recording in it are
set aside in `unusable/`, cut at the same time, and go when the clip's speaker is removed as a stranger. One with no readable page of audio before the stop is deleted and becomes a gap; one with nothing before the stop is deleted and discarded. A clip that finishes after its
session closed (stopped from `/admin/failures` while the bot was away, or an
upload retried later) still goes through `completeAudioSegment`, which saves
it late (`markSegmentReady`) or, when refused for good, deletes its upload and
local file. At startup recovery also lists the session directories under
`RECORDINGS_DIR/<guild>` whose sessions no longer record
(`getClosedSessionDirs`), before recovering the guild's own sessions, and in
the background saves or clears their clips (`saveUnsavedClips` with no run,
which discards no clip, makes a clip left `recording` with no usable audio a
gap, and deletes files too short to hold audio) and removes each directory once it is empty.
It also deletes the directories of sessions listed as deleted
(`deleted-sessions.ts`), as does every pass of `unsaved-clips.ts`; one the database merely doesn't know is left alone.

A clip without a file counts as gone only while its folder is there
(`clip-folder.ts`). With `clips/` missing, the disk with the recordings may just
not be mounted, so the clip stays `recording` or `failed` and its session closes
around it; once the folder is back, the passes over closed sessions save it. A
session that goes on without its folder, resumed or in the middle of a
recording, gets a new one and a note (`folder-made-again.json`, written first), so
that clips from before then still count as elsewhere.

Every clip has a file from the moment it begins (`makeClipFile`). One that never
got any audio has a file that is too short, and is discarded. One whose file is
gone though the folder is there becomes a gap (failed, never discarded) and is
still saved if its file turns up. It waits instead while its session's disk is
missing (`isRecordingsDiskMissing`), as the folder may be one that was left on
the mount point.

Libby makes the folders of servers and sessions again whenever she needs one,
also on an empty mount point, so they say nothing about the disk. Its own id
does (`recordings-disk.json` in the root, made by the first `/start` there);
a session keeps it in `sessions.recordings_disk`. An id that
isn't a UUID counts as none, and the next `/start` makes a new one. After a day, clips whose
session's folder is gone while that disk is there become gaps
(`settleLostClips`). So do clips whose upload failed before, which nothing waits for
once they are known to be lost (`LOST_CLIP_MESSAGE`; `endExpiredWait` does until then),
also in sessions that are over, whose pages say until then that Libby keeps trying. With another disk there, or none, they wait, as they do for
a session that doesn't say which disk it was on. An admin can end the wait with
"Go on without them" on the failures page.

A stranger's clip that is taken out while the folder is missing may still have a
sidecar there. `removeRecordedSegments` therefore also keeps a discarded row for a
clip the database never had, which refuses it later.

Without the folder, Libby can't read the notes of a stop either: she records
on, and says so in the log at startup.
