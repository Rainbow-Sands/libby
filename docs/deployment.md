# Deployment

## Docker Compose

`docker-compose.yml` runs Libby from prebuilt images
(`ghcr.io/rainbow-sands/libby/<service>:main`, built by
`.github/workflows/deploy.yml`):

| Service      | Role                                                    |
| ------------ | ------------------------------------------------------- |
| `postgres`   | PostgreSQL 16                                           |
| `db-migrate` | Runs the Drizzle and pg-boss migrations, then exits     |
| `discord`    | The Discord bot; keeps clips in the `recordings` volume |
| `worker`     | Transcription, recaps and world updates                 |
| `web`        | The web app, on port 3000                               |

The application services start only after `db-migrate` succeeds, so upgrading
is `docker compose pull && docker compose up -d`.

Not included: S3-compatible storage, and the AI models (see
[AI providers](ai-providers.md)). Put a reverse proxy with TLS in front of
`web` and set `ORIGIN` to its public address.

1. Copy `.env.example` to `.env` and replace every placeholder: new
   `SESSION_SECRET` and `SECRETS_KEY` (`openssl rand -base64 32`), the
   Postgres password, your storage settings, and the Discord application (see
   [Discord bot](discord-bot.md)). Remove `LIBBY_DEV_LOGIN`.
2. Set `ADMIN_DISCORD_IDS` to your Discord user ID.
3. `docker compose up -d`, sign in with Discord, and set up the AI providers.

To run without Docker, fill in `.env`, run
`pnpm --filter @rainbot/db db:migrate`, and start each service the way its
`packages/<service>/Dockerfile` does. The bot and worker need ffmpeg.

The bot sets `idle_in_transaction_session_timeout` when it connects to
Postgres, which PgBouncer refuses unless its `ignore_startup_parameters` names
it. PgBouncer then drops the setting, and a transaction the bot lost its
connection in can block `/start` in that Discord server until Postgres notices.

Compose builds each service's `DATABASE_URL` from the `POSTGRES_*` values and
passes `ORIGIN` to the bot and worker as `WEB_URL`.

On shutdown the bot saves the clips in progress (up to 45 seconds) and leaves
sessions for recovery to resume when it starts again; the worker lets running
jobs finish for 15 seconds and hands the rest back to the queue.

## Admins

Each sign-in makes the users listed in `ADMIN_DISCORD_IDS` admins. The list
only grants admin, so taking an ID out of it doesn't remove anyone. If the list
has an invalid ID, the web app doesn't start; the bot logs an error, ignores the
whole list and keeps recording.

To remove an admin, use **Remove admin…** on their row in **Admin › Members**.
You can't remove yourself, and Libby always keeps at least one admin. If the
user is still in `ADMIN_DISCORD_IDS`, their next sign-in makes them an admin
again, so take them out of the list too and restart the web app and the bot.
Every grant and removal is recorded, and the Members page lists the most recent.

Admins set up AI providers, retry failed sessions, see every campaign, and
manage users and DM access (see [DM access and billing](billing.md)).

## Storage

Keep both buckets private. Transcripts and session ledgers go in the artifact
bucket; recaps and titles stay in Postgres.

While the worker can't reach the storage, sessions wait and go on by themselves
once it answers; **Admin › Failures** says so, and each session fails after
`AI_OUTAGE_MAX_HOLD_HOURS`. To see whether a bucket takes writes again, the
worker writes a 64 KB object named `libby-storage-check` to it. You can delete
that object.

**Use two buckets.** If `S3_BUCKET_AUDIO` and `S3_BUCKET_ARTIFACT` name the same
one, a rule there that deletes old files would delete transcripts, session
notes, world pictures and voice samples too, and Libby can't bring them back.
She still records and runs, but warns on **Admin › Failures** and in each
service's log until it's fixed. To move to two buckets:

1. Remove any such rule now, or limit it to the prefix `sessions/`, where the
   audio is (the next paragraph says what deleting audio costs). The rule must
   match the beginning of an object's key: transcripts, notes and voice samples
   are under `campaigns/<id>/sessions/`, so one that matches `sessions/`
   anywhere would delete them.
2. Make a second bucket for the audio, with the same access for Libby.
3. When nobody is recording or uploading, copy everything under `sessions/` and
   `uploads/` into it, keeping the keys. `uploads/` has notes about uploads that
   have no session yet: without its note, an upload never gets one.
4. Set `S3_BUCKET_AUDIO` to the new bucket and restart Libby's services. The
   warning goes away then, but steps 5 and 6 are still needed.
5. Copy `sessions/` and `uploads/` once more, for anything saved in between.
6. Check that the copy to the new bucket finished without errors, then delete
   `sessions/` and `uploads/` from the old one, and nothing else there. Libby no longer uses
   that copy, so she won't delete its audio when a session is deleted.

Move the audio, not the rest: Libby looks for voice samples only in the bucket
`S3_BUCKET_ARTIFACT` names.

**A lifecycle expiration rule** is allowed on the audio bucket only, never on the
artifact bucket, which holds the transcripts. Give it 30 days or more, and set
`AUDIO_KEEP_DAYS` to the same number for the bot, the worker and the web app.
Libby deletes nothing by that setting. It is how she knows what the rule does: her
pages and messages say how long audio is kept, she reminds the channel of a session
waiting for billing 7 days before its audio may go, and she tells audio that expired
from audio that shouldn't be missing. `/admin/failures` warns when the value can't be
read, leaves no room for the reminder (7 days or fewer), or differs between the
services.

What a rule loses for good:

- sessions that waited longer than that for a DM's billing. One whose audio is all
  gone ends as failed, and uses no trial session. One with some of it left is
  written from that, and its page says what is missing;
- failed clips that nobody ran again in time;
- transcribing an old session again. Its transcript, recap and world pages stay.

Without a rule, leave `AUDIO_KEEP_DAYS` unset. With a rule and no setting, Libby
promises to keep audio that will be deleted. Libby herself removes a session's
audio only when the session is deleted. An uploaded per-player file is kept beside
the clips cut from it, so such a session takes the room of both.

The worker and the web app must be allowed to list the audio bucket. The worker
looks there for uploads the web app stored while the database was away, and makes
their sessions; the web app shows admins those that still wait on
`/admin/failures`, and says there when it can't list them.

No filesystem is shared between services. The bot needs a lasting folder of its
own (see [The recordings folder](#the-recordings-folder)); the worker only has
scratch files in its temporary directory. The web app and the bot need read
access to the artifact bucket; the worker needs read and write.

A client sending a body slowly can hold a web connection open for up to
`REQUEST_TIMEOUT`, on any route. Lower it if nobody uploads sessions, or put a
reverse proxy with its own body timeouts in front of the web service.

### The recordings folder

The bot writes clips, and notes about its sessions, to `RECORDINGS_DIR`. **Keep
that folder on a disk or volume that survives a restart, a deploy and a new
container.** Losing it costs:

- **Audio that isn't saved yet.** Until a clip is uploaded, its file there is
  the only copy. That is every clip still being recorded and, while the
  database or the storage is down, every clip since then.
- **A stop.** When someone stops a recording while the database is down, only a
  note in this folder says so. Without it, a bot that restarts before the
  database is back can start recording that session again. Two rarer notes are
  lost too: that a `/start` failed, so its session could be resumed after all,
  and which clips of people who weren't in the session are still to be removed.

`docker-compose.yml` keeps it in the `recordings` volume, which only the bot
uses. The volume outlives `docker compose down`, but `docker compose down -v`
deletes it, together with the database. Its full name starts with the Compose
project's name, so under another project name the bot starts with an empty
volume.

With your own Compose file or without Docker, set `RECORDINGS_DIR` yourself.
The default is in the temporary directory, which a new container starts without
and many systems empty at a restart.

#### When the folder can't be written to

Before every recording Libby writes a file to `RECORDINGS_DIR`. When that fails
several times, takes more than 5 seconds, or leaves less than 100 MB free, she records in her fallback folder
instead (`RECORDINGS_FALLBACK_DIR`, by default `rainbot-fallback` in the temporary
directory), if at least 100 MB are free there. If they aren't, she goes on in `RECORDINGS_DIR` for as long as
it takes anything. When both are only slow to write a file out, she records in `RECORDINGS_DIR`. She waits up to
45 seconds for a folder that hasn't taken the file at all yet. When neither works, `/start` says that she can't
save audio. The failures page shows both under **Recordings folder**. She goes
back to `RECORDINGS_DIR` with the first recording after it works again. Once it had less than
100 MB free, it needs at least 200 MB for that, so that she doesn't go back and forth. A
recording stays in the folder it began in, also when the other one works again or Libby restarts
meanwhile. When its folder can't take a small note, such as who asked her to stop or which clips aren't
the session's, the note goes to the other folder. She copies the last one and the note of a stop back once
the session's own folder takes them again.

A disk can also stop answering at all, such as a network mount whose server is gone. **That can
stop the whole bot, in every server, until the disk answers again,** and a recording on that disk usually
does. She looks at both folders every 10 seconds. Only when a look finds it before anything else needs the
disk does she leave that folder alone: then sessions in the other folder go on as usual, and those in that
one are finished once it answers. A disk that is only slow is used like any other.

She doesn't use a fallback folder that another user of the computer made in a directory where
everyone may make some, such as `/tmp`, nor a link of theirs. The log says so. There may still be audio in it
that isn't uploaded yet, for example when you copied the folder back as another user than the one Libby runs
as, so don't delete it: give it to her user with `chown`, as in step 2 below. She makes her own so that nobody else
can read it, and takes the rights of others away from the default one if it was there before. She never changes the
rights of a folder that you set in `RECORDINGS_FALLBACK_DIR`: give her one that nothing else uses and that only
her user can open (`chmod 700`), never a shared one such as `/tmp` itself. The log warns when others can
read or change what is in it.

**By default the fallback folder is inside the container, and a new container
starts without it.** A deploy, `docker compose up` after a change, and
`docker compose down` all replace the container, and with it the audio there that isn't
uploaded yet. Clips already uploaded are safe. A session that lost clips this way
waits for them, as Libby can't tell a lost folder from a missing disk, until you choose "Go on without them" on the
failures page. A recording that is under way goes on in the new container, without those clips. So while the entry is on the failures page:

1. Repair the disk without replacing the container: free space, mount it again or
   correct its permissions on the host. A disk that was mounted again on the host only shows in the
   container after `docker compose restart discord`, which is fine, as it keeps the container.
2. If the container has to be replaced, for example to change a mount, end all recordings first and wait until
   no `clips` folder in the fallback folder holds an `.ogg` file. That needs the
   storage and the database, but not the broken disk. A session that was stopped while the
   database was down has to be closed by then too: there is no `stopped.json` left. Its note is lost
   with the container, and she could record that session again. Or keep the folder: `docker compose stop discord`, copy it
   out as a tar file, which keeps its owner, and into the new container before that starts. With the default
   folder:

   ```sh
   docker compose stop discord
   docker compose cp -a discord:/tmp/rainbot-fallback - > rainbot-fallback.tar
   tar tvf rainbot-fallback.tar   # the audio is in it
   docker compose up --no-start discord
   docker compose cp -a - discord:/tmp < rainbot-fallback.tar
   docker compose up -d discord
   ```

   If it was copied in another way and the log says that she isn't using it, make it hers again (she is root
   in the image): `docker compose exec discord chown -R 0:0 /tmp/rainbot-fallback`.
   A plain `up` would start the bot before the copy is there. Keep the tar file until the entry is
   gone, and then delete it: it holds the same audio.

The entry goes away by itself once `RECORDINGS_DIR` works and everything in the
fallback folder is uploaded. Libby checks at startup, at every `/start` and about every 5
minutes. If its "Last checked" is much older, the bot isn't running or can't reach the database.

To keep that audio in a new container too, set `RECORDINGS_FALLBACK_DIR` to a folder on a volume on
another disk than `RECORDINGS_DIR`. The setting alone isn't enough: the volume also needs a line under
`volumes:` of the `discord` service in `docker-compose.yml`.

**Before you change `RECORDINGS_DIR` or `RECORDINGS_FALLBACK_DIR`,** end all recordings and wait until neither
folder has an `.ogg` file in a `clips` folder, a `stopped.json` or a `removed-clips.json`. Libby looks only in the two folders that
are set. Audio left in another one isn't uploaded. Without a note left there she could record a session again that
someone stopped, or keep a clip of someone who wasn't part of it. If she can tell from the folder that
stayed the same, the log warns of it at the next start.

#### Moving the folder

To move the folder, use one of these two ways:

- **Empty it first.** With the database and the storage up, end all recordings
  and wait until no `clips` folder holds an `.ogg` file and there is no
  `stopped.json`, then stop the bot and start it with the new folder. Files in
  an `unusable` folder never go away, so don't wait for those.
- **Copy it,** if clips can't be saved first. Stop the bot, copy the whole
  folder, mount the copy at the same path as before, and leave `RECORDINGS_DIR`
  as it was (unset if it was unset).

**Don't start the bot with a copy at another path.** The database knows each
session's folder by its full path, so Libby doesn't find the clips in the copy.
They wait, and hold up their session's transcript, until the copy is at the
right path or an admin uses **Go on without them** on the failures page to go on
without them. She says nothing about clips that hadn't reached the database yet.

If the old folder is inside a container, move it before an update, which removes
that container. `docker cp` copies it out, also from a stopped container. Copy
it into a folder that doesn't exist yet: otherwise everything ends up one level
deeper, where the bot doesn't find it.

## After a long lock on the database

Work that stops is on the failures page, with a button to restart it. There is
one exception: while something else, such as a manual query, locks a campaign's
row for more than ten minutes, recap links and rewrites of old recaps can stop
without an entry there. Start them again with:

```sh
docker compose exec worker node packages/worker/src/scripts/link-recaps.ts --all
docker compose exec worker node packages/worker/src/scripts/backfill-recaps.ts --all
```

Both ask the model, and both skip what is done. The first asks once for each recap
without links. The second rewrites every recap from before sectioned recaps, and
then goes on with the campaign's world, which asks for each session that isn't in
it yet. Name campaign ids instead of `--all` to do only those.

## Environment variables

`.env.example` lists every variable with a comment. Service names match
`docker-compose.yml`.

### Core and authentication

| Variable                                            | Used by                          | Description                                                                    |
| --------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------ |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | postgres, Compose                | Create the database; Compose builds `DATABASE_URL` from them                   |
| `DATABASE_URL`                                      | db-migrate, discord, worker, web | PostgreSQL connection string                                                   |
| `DISCORD_TOKEN`                                     | discord, worker                  | Bot token; the worker uses it to post session links                            |
| `DISCORD_APPLICATION_ID`                            | discord, web                     | Discord application ID, for commands and OAuth                                 |
| `DISCORD_CLIENT_SECRET`                             | web                              | Discord OAuth client secret                                                    |
| `SESSION_SECRET`                                    | web                              | Signs login sessions                                                           |
| `SECRETS_KEY`                                       | discord, worker, web             | Encrypts AI provider keys saved on the admin page                              |
| `ADMIN_DISCORD_IDS`                                 | web, discord                     | Optional comma-separated Discord user IDs made admins when they sign in        |
| `ORIGIN`                                            | web, Compose                     | Public web origin; Compose passes it to discord and worker as `WEB_URL`        |
| `WEB_URL`                                           | discord, worker                  | Public web origin for links posted in Discord; set it yourself outside Compose |
| `LIBBY_DEV_LOGIN`                                   | web                              | `1` turns on `/auth/dev` under `vite dev`; leave it out in production          |
| `BODY_SIZE_LIMIT`                                   | web                              | Largest upload request (Compose default `10G`)                                 |
| `REQUEST_TIMEOUT`                                   | web                              | Seconds an upload may take to arrive, 1 to `604800` (default `10800`, 3 hours) |

### DM access and billing

All optional; see [DM access and billing](billing.md).

| Variable                  | Used by              | Description                                                        |
| ------------------------- | -------------------- | ------------------------------------------------------------------ |
| `PADDLE_API_KEY`          | web                  | Paddle API key                                                     |
| `PADDLE_CLIENT_TOKEN`     | web                  | Paddle.js client-side token                                        |
| `PADDLE_WEBHOOK_SECRET`   | web                  | Secret of the `<ORIGIN>/billing/webhook` destination               |
| `PADDLE_PRICE_ID`         | web, discord, worker | Monthly subscription price; with the three above, turns billing on |
| `PADDLE_SPONSOR_PRICE_ID` | web                  | One-time price for a month of credit; unset turns sponsorships off |
| `PADDLE_ENVIRONMENT`      | web                  | `sandbox` (default) or `production`; must match the key and token  |
| `PADDLE_API_BASE`         | web                  | Overrides the Paddle API origin (a mock, tests)                    |
| `DM_TRIAL_SESSIONS`       | web, discord, worker | Free sessions for a new DM; unset or `0` turns the trial off       |

### Storage

| Variable               | Used by              | Description                                                                          |
| ---------------------- | -------------------- | ------------------------------------------------------------------------------------ |
| `S3_BUCKET_AUDIO`      | discord, worker, web | Private bucket for clips and uploads, not the artifact bucket                        |
| `AUDIO_KEEP_DAYS`      | discord, worker, web | Days after which a rule on the audio bucket deletes files; unset means there is none |
| `S3_BUCKET_ARTIFACT`   | discord, worker, web | Private bucket for transcripts and session ledgers                                   |
| `S3_REGION`            | discord, worker, web | Storage region                                                                       |
| `S3_ENDPOINT`          | discord, worker, web | Endpoint for non-AWS storage (SeaweedFS, MinIO, R2); omit for AWS                    |
| `S3_FORCE_PATH_STYLE`  | discord, worker, web | `true` when the provider needs path-style requests                                   |
| `S3_ACCESS_KEY_ID`     | discord, worker, web | Static access key; omit both keys to use the AWS provider chain                      |
| `S3_SECRET_ACCESS_KEY` | discord, worker, web | Static secret; set with the access key                                               |

### Recording and processing

All optional; blank uses the default.

| Variable                           | Used by      | Default                    | Description                                                                                                       |
| ---------------------------------- | ------------ | -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `EMPTY_CHANNEL_GRACE_SECONDS`      | discord      | `900`                      | Seconds the voice channel may stay empty before recording ends; `0` ends at once                                  |
| `RECORDINGS_DIR`                   | discord      | `$TMPDIR/rainbot`          | Where clips wait to be uploaded; must last (see [above](#the-recordings-folder))                                  |
| `RECORDINGS_FALLBACK_DIR`          | discord      | `$TMPDIR/rainbot-fallback` | Where Libby records while `RECORDINGS_DIR` can't be written to (see [above](#when-the-folder-cant-be-written-to)) |
| `RECORDING_STALL_MINUTES`          | web          | `30`                       | Minutes with no clip and no bot heartbeat before a recording shows as Stalled (≥ 15)                              |
| `TRANSCRIPTION_CONCURRENCY`        | worker       | `4`                        | Clips transcribed at once                                                                                         |
| `PROCESSING_CONCURRENCY`           | worker       | `2`                        | Sessions processed at once by one worker                                                                          |
| `TRANSCRIPTION_MAX_ATTEMPTS`       | worker       | `12`                       | Attempts for a clip's transcription before it fails                                                               |
| `PROCESSING_MAX_ATTEMPTS`          | worker       | `13`                       | Attempts for a processing step before it fails                                                                    |
| `AI_OUTAGE_MAX_HOLD_HOURS`         | worker, web  | `168`                      | Hours work waits for an unreachable or busy provider, or for storage, before it fails                             |
| `AI_REQUEST_TIMEOUT_SECONDS`       | worker       | `1800`                     | Wait for a background AI answer to start or continue (at most `10800`)                                            |
| `AI_TRANSCRIPTION_TIMEOUT_SECONDS` | worker       | `300`                      | The same for one clip, plus the clip's length (at most `10800`)                                                   |
| `AI_DIARIZATION_TIMEOUT_SECONDS`   | worker       | `14400`                    | The same for speaker detection (at most `28800`)                                                                  |
| `AI_CHAT_TIMEOUT_SECONDS`          | web, discord | `300`                      | The same for Ask Libby                                                                                            |

Keep the clocks of the machines running the web app and the bot in sync (NTP).
When an admin stops a recording the bot lost, the web app notes the time, and
the bot drops what it recorded later by its own clock. A few seconds of
difference keep or drop that much audio around the stop.

What Libby does when these run out is described in
[AI providers](ai-providers.md#when-a-provider-cant-do-the-work).
