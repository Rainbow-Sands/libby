# rainbot-sands

Discord bot that records tabletop RPG sessions, transcribes them with
whisper.cpp, and generates sectioned recaps with local or cloud
language models. pg-boss provides a durable queue in PostgreSQL alongside the
pipeline state, while S3-compatible object storage holds activation audio and
generated session artifacts.

## Packages

| Package            | Description                                                          |
| ------------------ | -------------------------------------------------------------------- |
| `@rainbot/discord` | Discord bot — joins voice channels and records audio                 |
| `@rainbot/storage` | S3-compatible object access and artifact validation                  |
| `@rainbot/worker`  | pg-boss worker — transcription, aggregation, inference, notification |
| `@rainbot/db`      | Drizzle schema, pg-boss client, and durable processing state         |
| `@rainbot/web`     | SvelteKit frontend                                                   |

## Requirements

- Node.js 24
- pnpm
- ffmpeg (for the Discord bot and the worker)
- PostgreSQL
- S3-compatible object storage
- A transcription server with the OpenAI audio API (whisper.cpp, optionally behind llama-swap)
- A local or cloud language model provider (Anthropic, OpenAI, or any OpenAI-compatible server)

## Local development

From a fresh clone to a logged-in browser, with no Discord application and no
cloud accounts. You need Node.js 24, pnpm 12, and Docker with Compose v2.

```sh
pnpm install
pnpm dev:setup
pnpm --filter @rainbot/web dev
```

Then open <http://localhost:5173/auth/dev>, type a name, and press **Sign in**.

`pnpm dev:setup` is safe to run again. It:

1. copies `.env.example` to a root `.env` if there is none, with fresh random
   `SESSION_SECRET` and `SECRETS_KEY`;
2. gives this checkout its own Docker Compose project and host ports, and
   keeps them in `.env` (see below);
3. starts PostgreSQL 16 and SeaweedFS (S3-compatible storage) from
   `docker-compose.dev.yml` under that project and waits for both to be
   healthy;
4. creates the `S3_BUCKET_AUDIO` and `S3_BUCKET_ARTIFACT` buckets;
5. runs the Drizzle and pg-boss migrations.

`pnpm dev:down` stops this checkout's containers and keeps their data;
`pnpm dev:down --volumes` also deletes it. With your own Postgres and storage,
point `.env` at them and run `pnpm dev:setup --no-docker`, which leaves `.env`
as it is.

### One stack per checkout

Each checkout (a clone or a git worktree) runs its own Postgres and SeaweedFS,
so several can run side by side on one machine without sharing a database. On
its first run `pnpm dev:setup` picks, and writes into `.env`:

| Key                 | Default                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `LIBBY_DEV_PROJECT` | `libby-dev-<folder>`, from the checkout's folder name               |
| `LIBBY_DEV_PG_PORT` | A free port between 20000 and 31999, derived from the checkout path |
| `LIBBY_DEV_S3_PORT` | The port after it                                                   |
| `DATABASE_URL`      | `postgresql://…@localhost:<LIBBY_DEV_PG_PORT>/…`                    |
| `S3_ENDPOINT`       | `http://localhost:<LIBBY_DEV_S3_PORT>`                              |

Later runs reuse what `.env` holds, so a checkout always gets the same stack.
The stack's volumes carry a `dev.libby.checkout` label with the checkout's
folder, which outlives its containers. `pnpm dev:setup` refuses to start a
project whose label names another folder, or that has no label, and
`pnpm dev:down` acts only when the label proves the project is this
checkout's. If `dev:setup` fails to start the stack (say a port was taken in
the meantime), the ports it picked aren't written to `.env`, so the next run
picks again. If another
checkout with the same folder name already owns `libby-dev-<folder>`, the name
also gets a short hash of the full path. An `.env` that predates these keys
gains only the missing ones; `DATABASE_URL` and `S3_ENDPOINT` change only while
they still hold the shared `.env.example` defaults (ports 5432 and 8333), and
`dev:setup` says which keys it added or changed.

To choose the values yourself, set `LIBBY_DEV_PROJECT`, `LIBBY_DEV_PG_PORT`
and `LIBBY_DEV_S3_PORT`, or `LIBBY_DEV_PORT_BASE` (Postgres on the base port,
S3 on the next), in `.env` or in the shell for the first run. Once `.env` has
a value, edit it there; the shell no longer changes it. Don't set
`COMPOSE_PROJECT_NAME` in `.env`, which would also rename the production and
test projects.

When you copy `.env` into another checkout to bring your keys along, delete
the `LIBBY_DEV_*` lines (and `DATABASE_URL` and `S3_ENDPOINT` if they point at
the first checkout's ports) before running `pnpm dev:setup` there; otherwise
setup stops and tells you to.

Stacks started before this change belong to the shared project `libby-dev`.
Stop it, after checking no other checkout still uses it, with
`docker compose -p libby-dev -f docker-compose.dev.yml down`.

Two checkouts side by side:

```sh
git worktree add ../libby-review main
cd ../libby-review && pnpm install && pnpm dev:setup   # libby-dev-libby-review
pnpm --filter @rainbot/web dev                         # Vite takes 5174 if 5173 is busy
pnpm dev:down                                          # stops libby-dev-libby-review only
```

Vite moves to the next free port when 5173 is taken and prints the address;
`ORIGIN` and `WEB_URL` in `.env` still say 5173, which only matters for
Discord login and the links the worker posts to Discord.

### Dev sign-in

`/auth/dev` signs you in as any local user without Discord, with the same
signed session cookie a Discord login gets. It can create the user, give them
an active subscription (so they can create campaigns), and make them a site
admin (to set up AI providers). Users already in the database are listed to
sign in as with one click. While it is on, every page shows a "Dev sign-in is
on" banner.

It is on only when both `NODE_ENV=development` (which `vite dev` sets) and
`LIBBY_DEV_LOGIN=1` hold at runtime. Otherwise `/auth/dev` answers 404. The
Docker image's build (`vite build`) compiles it off, since SvelteKit's `dev`
flag is the constant `false` there; any other way of running the app still
relies on those two settings. `docker-compose.yml` doesn't pass
`LIBBY_DEV_LOGIN` on.

### What needs real credentials

| Part                | Runs locally with `.env.example`?         | Needs                                                                  |
| ------------------- | ----------------------------------------- | ---------------------------------------------------------------------- |
| Web app             | Yes                                       | Nothing more; sign in at `/auth/dev`                                   |
| Worker              | Yes (`pnpm --filter @rainbot/worker dev`) | An AI provider set under **Admin › AI providers** to process sessions  |
| Transcription       | With an OpenAI-compatible audio server    | A whisper.cpp server (optionally behind llama-swap), set as a provider |
| Discord bot         | No                                        | A real bot token, application ID and a server to record in             |
| Log in with Discord | No                                        | `DISCORD_APPLICATION_ID` and `DISCORD_CLIENT_SECRET` from a real app   |

To process sessions without Discord, run the worker beside the web app,
sign in as a site admin, add a provider (any OpenAI-compatible server, such as
llama-swap or Ollama, works and needs no key), pick the models, then create a
campaign and upload recordings from its **Ingest audio** page. The worker
starts with the placeholder `DISCORD_TOKEN`: it uses the token only to post
session links to the Discord channel a recording started in, and uploaded
sessions have none.

The Discord bot (`pnpm --filter @rainbot/discord dev`) needs a real
`DISCORD_TOKEN` and `DISCORD_APPLICATION_ID` (see "Discord bot setup" below)
and ffmpeg. `pnpm dev` starts every package, the bot included, so with the
placeholder token run the web app and worker on their own instead.

## Setup

```sh
pnpm install
```

Copy `.env.example` to a root `.env` and fill in the values needed by the
services you run:

```sh
cp .env.example .env
```

Set `ADMIN_DISCORD_IDS` to your own Discord user ID (Discord settings ›
Advanced › Developer Mode, then right-click your name › Copy User ID). Admins
configure AI providers and models, retry failed sessions, see every campaign,
and manage users on the admin page; nothing is processed until an admin has
picked the models.

Run database migrations:

```sh
pnpm --filter @rainbot/db db:migrate
```

### Admins and subscriptions

Each sign-in to the web app marks the users listed in `ADMIN_DISCORD_IDS` as
admins. It only grants admin, so changing the list never locks anyone out:
taking an ID out of it leaves that user an admin.

To remove someone's admin, open **Admin › Members** and use **Remove admin…**
on their row. You can't remove your own, and Libby always keeps at least one
admin; the row says why when the button isn't there. If the user is still
listed in `ADMIN_DISCORD_IDS`, the confirmation and their row say so: their
next sign-in makes them an admin again, so take them out of the list too
(and restart the web app).

Every grant and removal is recorded with who was changed, who changed them,
when, and where it came from (`ADMIN_DISCORD_IDS` at sign-in, the dev sign-in,
or the Members page). The Members page lists the most recent ones.

Opening a campaign takes one of the following. While billing is on, so do
recording with `/start`, uploading audio and Ask Libby:

- admin;
- **free access** or **months of credit**, which admins give and take back on
  the **Admin › Members** page (every grant is kept in an audit trail);
- a paid **subscription**, when billing is set up (below);
- a free **trial** of `DM_TRIAL_SESSIONS` sessions (off when unset), counted
  across every campaign the DM runs; a failed session doesn't count, and
  deleting a session doesn't give its slot back.

Players join through a DM's invite and need none of these. When a DM has none
left, their campaigns are **paused**: everything stays readable and nothing is
deleted, but `/start`, uploads and Ask Libby wait until the DM has access
again. Sessions already recorded still finish processing.

Without the `PADDLE_*` variables billing is off, and Libby works as it did
before billing: only admins, and DMs an admin gave free access, open
campaigns; there is no trial, no campaign ever pauses, and no page shows a
price, a subscribe button, the account page or sponsorships. That is what a
self-hosted install wants, and how to deploy until Paddle is set up.
`PADDLE_PRICE_ID` is what turns billing on, so give it to the bot as well as
the web app (`docker-compose.yml` does), or the bot never pauses a campaign.

Upgrading keeps everyone running: migration `0051_dm_subscriptions` gives
every existing DM (and everyone an admin had set to active) free access for
good, recorded in the audit trail as grandfathered. Free access includes opening
campaigns, so an existing DM who wasn't set to active can now open more, even
with billing off.

### Billing (Paddle)

Billing uses [Paddle Billing](https://developer.paddle.com), which is the
merchant of record: it charges, works out and remits sales tax, and shows the
tax at checkout. Libby shows prices before tax ("$10 CAD a month, plus tax
where applicable").

- **Subscribe** and **sponsor** open Paddle's checkout overlay (Paddle.js) on
  Libby's own page. A sponsorship is a one-time payment for months of credit.
- **Manage subscription** on the account page opens Paddle's customer portal
  (change card, receipts, cancel).
- **Webhooks** keep each DM's subscription in step. Libby checks the
  `Paddle-Signature` header and handles each event once.
- **Credit** stacks on top of a paid subscription: Libby moves the
  subscription's next charge (`next_billed_at`, with `do_not_bill`) to when
  the credit ends, so nobody pays twice for the same month. A DM who subscribes
  while holding credit pays for the first month at checkout, and that month
  starts when the credit runs out.
- A failed renewal makes the subscription past due. The DM keeps running
  games while Paddle retries for 7 days (the dunning window below); then
  Paddle cancels it and the DM's campaigns pause.

Set it up in the Paddle **sandbox** first
([sign up](https://sandbox-vendors.paddle.com/signup); a sandbox account
needs no verification), then repeat in the live account with
`PADDLE_ENVIRONMENT=production`:

1. **Product and prices.** In **Catalog › Products**, create a product "Libby
   DM" with the tax category for software (standard digital goods). Add two
   prices to it, leaving tax mode at the account setting (prices exclusive of
   tax):
   - a **recurring** price: **CAD 10.00**, billed **monthly**, no trial. Its id
     (`pri_…`) is `PADDLE_PRICE_ID`;
   - a **one-time** price: **CAD 10.00**, named "One month, sponsored", with
     quantity 1 to 12. Its id is `PADDLE_SPONSOR_PRICE_ID` (leave it unset to
     turn sponsorships off). Libby logs a warning if the two prices differ.
2. **Default payment link.** In **Checkout › Checkout settings**, set the
   default payment link to a page on Libby's domain (for example
   `https://<your domain>/run-a-game`). Paddle needs it before checkout opens.
3. **Domain approval (live only).** In **My account › Settings › Website
   approval**, have Libby's domain approved. The sandbox opens checkout on any
   domain, `localhost` included.
4. **API key.** In **Developer tools › Authentication**, create an API key
   with these permissions: prices (read), transactions (read), subscriptions
   (read and write), customers (read) and customer portal sessions (write). It
   is `PADDLE_API_KEY` (`pdl_sdbx_apikey_…` in the sandbox).
5. **Client-side token.** On the same page, create a client-side token. It is
   `PADDLE_CLIENT_TOKEN` (`test_…` in the sandbox). Paddle.js uses it in the
   browser, where it is safe to show.
6. **Webhook.** In **Developer tools › Notifications**, add a destination
   with the URL `<ORIGIN>/billing/webhook` and these events:
   `subscription.created`, `subscription.updated`, `subscription.canceled`,
   `subscription.past_due` and `transaction.completed`. Its secret key
   (`pdl_ntfset_…`) is `PADDLE_WEBHOOK_SECRET`.
7. **7-day grace.** In **Retain › Payment recovery**, set the recovery window
   to 7 days and the subscription status after it to **Canceled**.
8. The **customer portal** needs no setup. Refunds use Paddle's defaults; a
   refund doesn't take back sponsored months, so an admin takes them back on
   the Members page.

Paddle can't reach `localhost`, so to receive sandbox webhooks locally,
expose the dev server with a tunnel and point the destination at it. Paddle's
**Developer tools › Simulations** sends test events.

**Admin › Failures** lists sessions in every campaign that failed, finished
with gaps in the transcript, or stopped making progress, with the reason, the
raw error and a retry, plus sessions held for the AI settings and any AI
provider Libby can't reach right now. The header's Admin link shows how many
no admin has marked handled yet, counting each outage once.

## Development

```sh
pnpm --filter @rainbot/discord dev
pnpm --filter @rainbot/worker dev
pnpm --filter @rainbot/web dev
```

## Environment variables

Service names below match `docker-compose.yml`; `db-migrate` is the
`@rainbot/db` migration image.

### Core and authentication

| Variable                                            | Used by                          | Description                                                                                      |
| --------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------ |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | postgres, Docker Compose         | Creates PostgreSQL and constructs container `DATABASE_URL` values                                |
| `DATABASE_URL`                                      | db-migrate, discord, worker, web | PostgreSQL connection string                                                                     |
| `DISCORD_TOKEN`                                     | discord, worker                  | Bot token; worker uses it to post completed-session links                                        |
| `DISCORD_APPLICATION_ID`                            | discord, web                     | Discord application ID for commands and OAuth                                                    |
| `DISCORD_CLIENT_SECRET`                             | web                              | Discord OAuth client secret                                                                      |
| `SESSION_SECRET`                                    | web                              | Secret used to sign login sessions                                                               |
| `SECRETS_KEY`                                       | discord, worker, web             | Encrypts AI provider API keys saved on the admin page (`openssl rand -base64 32`)                |
| `ADMIN_DISCORD_IDS`                                 | web                              | Optional comma-separated Discord user IDs made admins when they sign in                          |
| `ORIGIN`                                            | web, Docker Compose              | Public web origin; Compose also passes it to discord and worker as `WEB_URL`                     |
| `WEB_URL`                                           | discord, worker                  | Public web origin used in Discord links; required when running locally                           |
| `BODY_SIZE_LIMIT`                                   | web                              | Maximum manual-upload request size; Compose defaults it to `10G`                                 |
| `REQUEST_TIMEOUT`                                   | web                              | Seconds a whole request (an upload) may take to arrive, 1 to `604800`; defaults to `10800` (3 h) |

A client sending a body slowly can hold a web connection open for up to
`REQUEST_TIMEOUT`, on any route. Lower it if nobody uploads sessions, or put a
reverse proxy with its own body timeouts in front of the web service.

### DM access and billing

All optional. Billing is on only when the first four are set; setting some
but not all of them stops the web app at startup.

| Variable                  | Used by      | Description                                                                                               |
| ------------------------- | ------------ | --------------------------------------------------------------------------------------------------------- |
| `PADDLE_API_KEY`          | web          | Paddle API key (`pdl_sdbx_apikey_…` in the sandbox); billing is off unless the first four are set         |
| `PADDLE_CLIENT_TOKEN`     | web          | Paddle.js client-side token (`test_…` in the sandbox)                                                     |
| `PADDLE_WEBHOOK_SECRET`   | web          | Secret key of the `<ORIGIN>/billing/webhook` notification destination                                     |
| `PADDLE_PRICE_ID`         | web, discord | Recurring price a DM subscribes to (CAD 10.00 monthly); set, it turns billing on                          |
| `PADDLE_SPONSOR_PRICE_ID` | web          | One-time price for one month of credit; unset turns sponsorships off                                      |
| `PADDLE_ENVIRONMENT`      | web          | `sandbox` (default) or `production`; must match the key and token                                         |
| `PADDLE_API_BASE`         | web          | Override the Paddle API origin (a mock, tests)                                                            |
| `DM_TRIAL_SESSIONS`       | web, discord | Free sessions a new DM may run before paying; unset or `0` turns the trial off, as does billing being off |

### Audio and processing

| Variable                           | Used by              | Description                                                                                                                                                |
| ---------------------------------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMPTY_CHANNEL_GRACE_SECONDS`      | discord              | Seconds the voice channel may stay empty before recording ends (default: `120`)                                                                            |
| `RECORDING_STALL_MINUTES`          | web                  | Minutes with no new clip and no heartbeat from the bot before a recording shows as Stalled (default: `30`, at least `15`)                                  |
| `S3_ACCESS_KEY_ID`                 | discord, worker, web | Optional static access key; omit both credentials to use the AWS provider chain                                                                            |
| `S3_BUCKET_ARTIFACT`               | discord, worker, web | Private bucket for durable transcripts and session ledgers                                                                                                 |
| `S3_BUCKET_AUDIO`                  | discord, worker, web | Private, short-lived activation-audio bucket; web uses it for manual uploads                                                                               |
| `S3_ENDPOINT`                      | discord, worker, web | Optional shared S3-compatible endpoint; omit for AWS S3                                                                                                    |
| `S3_FORCE_PATH_STYLE`              | discord, worker, web | Set to `true` when the storage provider requires path-style requests                                                                                       |
| `S3_REGION`                        | discord, worker, web | Object-storage region                                                                                                                                      |
| `S3_SECRET_ACCESS_KEY`             | discord, worker, web | Optional static secret; must be set with the access key                                                                                                    |
| `TRANSCRIPTION_CONCURRENCY`        | worker               | Simultaneous activation transcriptions (default: `4`)                                                                                                      |
| `PROCESSING_CONCURRENCY`           | worker               | Sessions processed concurrently by one worker (default: `2`)                                                                                               |
| `PROCESSING_MAX_ATTEMPTS`          | worker               | Maximum attempts for a session processing step before failure (default: `13`)                                                                              |
| `TRANSCRIPTION_MAX_ATTEMPTS`       | worker               | Maximum attempts for an activation transcription before failure (default: `12`)                                                                            |
| `AI_OUTAGE_MAX_HOLD_HOURS`         | worker               | How long work waits for an unreachable AI provider before it fails (default: `168`, 7 days)                                                                |
| `AI_REQUEST_TIMEOUT_SECONDS`       | worker               | How long a background AI request waits for headers, or between pieces of its answer (default: `1800`, at most `10800`)                                     |
| `AI_TRANSCRIPTION_TIMEOUT_SECONDS` | worker               | The same for one clip's transcription, plus the clip's length; a clip of unknown length waits as long as background work (default: `300`, at most `10800`) |
| `AI_CHAT_TIMEOUT_SECONDS`          | web, discord         | The same for Ask Libby, which someone is watching (default: `300`)                                                                                         |
| `AI_DIARIZATION_TIMEOUT_SECONDS`   | worker               | How long speaker detection may sit with no answer from its server (default: `14400`, at most `28800`)                                                      |
| `RECORDINGS_DIR`                   | discord              | Where clips wait to be uploaded (default: `$TMPDIR/rainbot`); Compose mounts the `recordings` volume here                                                  |

Keep both buckets private. Transcript and session-ledger objects share the
artifact bucket under separate session/run prefixes; recap and title stay in
Postgres for fast page listings and URL previews. Configure an audio-bucket
lifecycle expiration as the provider-enforced retention boundary. Retain audio
for as long as transcript regeneration should remain available; the application
stores stable object keys and does not depend on signed URLs. Recorder and
manual-upload scratch files use each service's local temporary
directory and are removed after upload; no shared filesystem is required.
The web service and the Discord bot need artifact read access; the worker needs
read/write access.

## Discord bot setup

In the [Discord developer portal](https://discord.com/developers/applications),
open the application, go to **Bot › Privileged Gateway Intents** and switch on
**Message Content Intent**, then save. The bot asks for it (with the
`GuildMessages` intent) so it can answer questions in channels and read the
reply chain; without the toggle the bot fails to log in with "Used disallowed
intents". Bots in more than 100 servers need Discord's approval for it.

The bot also needs the **Read Message History** permission in the channels
where people ask, to read the messages a question replies to, alongside
**Send Messages** and **View Channel**.

### Asking Libby in Discord

Mention the bot (`@Libby who is Oskar?`) or reply to one of its messages,
and it answers like the web app's Ask Libby pane, about the campaign linked to
the server with `/link-campaign`. A reply carries the earlier messages of its
reply chain, so follow-ups work. Mentioning her name in text, `@everyone`,
`@here` and role mentions don't count, and other bots are ignored. Only
members of the campaign (and admins) get answers. In Discord she can't apply
wiki fixes; she points people to the web app for those. With several campaigns
linked to one server, she answers about the one whose `/reminder` channel the
question is in, or else the only one the asker belongs to.

## AI providers and models

AI providers and models are set by an admin in the web app under
**Admin › AI providers**, not in environment variables. A provider is
Anthropic, OpenAI, or any OpenAI-compatible server (llama-swap, llama.cpp,
vLLM, Ollama, OpenRouter) with a base URL and an optional API key. Keys are
encrypted with `SECRETS_KEY`; changing it means entering the keys again.

Each job has a default model, and a campaign can override any of them:

- **Recaps and world**: session ledger, recap, title, world updates, recap links.
- **Ask Libby**: the chat pane, and answers in Discord.
- **Transcription**: posts each clip to the provider's
  `/audio/transcriptions` endpoint, so it needs an OpenAI-compatible provider.

A job's thinking setting maps to Anthropic's adaptive thinking effort, OpenAI's
reasoning effort, or a llama.cpp thinking budget for OpenAI-compatible servers
(`none` is 0 tokens, `low` 2048, `medium` 8192, `high` 16384, `xhigh` 32768,
`max` unlimited).

When Libby can't do a piece of work, it holds it instead of failing it. While
a session's processing or world update is held, its page shows an **On hold**
notice saying why:

- **AI settings Libby can't use**: a job with no model, a transcription model
  or provider that can't transcribe audio, or a transcription provider that
  refuses the key. Clips, recap stages and world updates wait without
  spending retries. Libby checks again every minute (every five for a refused
  key) and carries on by itself once an admin fixes the settings. These holds
  never time out.
- **A provider Libby can't reach**: connection refused or reset, a DNS
  failure, a connect timeout, or a 502, 503, 504 or 521-524. Clips, recap
  stages, world updates and recap links wait while one worker probes the
  provider, from every 30 seconds up to every 10 minutes, and carry on by
  themselves when it answers. Work held for `AI_OUTAGE_MAX_HOLD_HOURS`
  (default 7 days) through an outage at least that old then fails as it would
  have without the hold: a clip becomes a gap in the transcript, a session in
  processing fails, and a world update is marked failed so the world moves on.
- **A busy provider**: one that answers 429 Too Many Requests twice in a row
  with nothing answered in between, or once with `Retry-After`, such as a
  local server at its concurrency limit. A lone 429 is an ordinary retry.
  Clips, recap stages, world updates and recap links wait without spending
  retries, for as long as `Retry-After` says or from 15 seconds up to 3
  minutes. Then one request tries; once the server takes it, the held work
  comes back 5 seconds apart, so the server is not met by the whole queue at
  once. The same `AI_OUTAGE_MAX_HOLD_HOURS` bound applies.
- **A slow provider**: one that took the connection but sent no answer, or
  stopped mid-answer, for `AI_REQUEST_TIMEOUT_SECONDS` (default 30 minutes),
  such as a local model loading or reading a very long prompt. The work is
  sent again a minute later without spending a retry, and shows the busy
  notice. After 6 slow answers in a row (about three hours at the default)
  each further one spends a retry, so a request that hangs the server still
  fails in the end. A clip waits `AI_TRANSCRIPTION_TIMEOUT_SECONDS` (default
  5 minutes) plus its own length instead, and is held only 3 times in a row,
  so a whisper server that takes clips but never answers turns them into gaps
  within about two hours. Ask Libby waits `AI_CHAT_TIMEOUT_SECONDS`
  once, without retrying, and then says her AI service is too slow right now.

A session that fails says Libby couldn't finish it. Only admins can retry
failed work, from the session page's manage menu; members get no retry
button.

## Single-microphone uploads

Members can upload one recording of the whole table on **Upload a session**.
The worker converts it to 16 kHz mono WAV and sends it to the **Speaker
detection** model picked under Admin › AI providers, which says who spoke
when. Each turn is then transcribed with the transcription model, and members
name each voice on the session's **Who's who** page before the recap is
written. Everything runs on your own servers; no third-party account is
needed.

Speaker detection is served by
[audio.cpp](https://github.com/0xShug0/audio.cpp)'s `audiocpp_server`, usually
behind llama-swap. A tested model is `audio-cpp/Nemotron-3-Diarization-GGUF`
(NVIDIA Sortformer, up to eight speakers, OpenMDW licence), set up in audio.cpp
with `"task": "diar"`. To use it, pick it in Admin › AI providers:

| Setting                   | Value                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------- |
| Provider                  | your llama-swap provider (OpenAI-compatible), base URL `http://llama-swap:8080/v1` |
| Speaker detection › model | the model's name in llama-swap, such as `nemotron-3-diar`                          |

The same provider that serves Whisper works; nothing else needs setting.
Libby posts the WAV to audio.cpp's batch route,
`<base URL>/batches/transcriptions`. llama-swap only routes the OpenAI routes
itself, so behind its `/v1` Libby goes through its passthrough,
`/upstream/<model>/v1/batches/transcriptions`. A provider whose base URL
already points at one model, such as
`http://llama-swap:8080/upstream/nemotron-3-diar/v1`, or at audio.cpp directly,
works too. Last, Libby tries `<base URL>/audio/transcriptions`, for servers
that answer with OpenAI's `diarized_json`. Where two people talk at once, the
overlap goes to whichever of them has the longer turn, so nothing is
transcribed twice. Until a model is picked, uploads wait with an "On hold"
notice and carry on once one is.

**Voice memory** is optional. Pick a **Voice memory** model and Libby embeds
each detected voice, so Who's who suggests the member whose voice it matched
in the campaign's earlier sessions. It uses audio.cpp's speaker task on
`/v1/tasks/run` (llama-swap serves it at `/audioapi/v1/tasks/run`; both are
tried). ReDimNet2+ (`suprim/redimnet2-plus-onnx`, Apache-2.0, ungated) works
well: convert it with audio.cpp's `tools/gguf/speaker_encoders_convert.py
redimnet` and serve it with `"task": "spk"`. Without it, voices are matched
by hand.

## Evaluating recaps

`packages/worker/eval/` holds synthetic sessions and a harness that runs the
real recap pipeline over them (session ledger, recap, title, world update and
recap links) without a database. Use it to show before-and-after output for
any prompt or model change.

```sh
pnpm --filter @rainbot/worker eval --kind openai-compatible \
  --base-url http://localhost:9292/v1 --model qwen4-35b-a3b --name my-change
pnpm --filter @rainbot/worker eval:compare eval/runs/baseline eval/runs/my-change
```

The provider can also come from `EVAL_PROVIDER_KIND`, `EVAL_BASE_URL`,
`EVAL_MODEL`, `EVAL_REASONING_EFFORT` and `EVAL_API_KEY` (read from the root
`.env` when present). Each run writes a folder under
`packages/worker/eval/runs/` with every stage's output, the model settings, the
commit and system-prompt hashes, a `scorecard.json` per fixture and a readable
`summary.md`. `eval:score <run>` re-scores a saved run after the checks
change, without calling a model. See `packages/worker/eval/README.md` for the
fixtures and the checks.
