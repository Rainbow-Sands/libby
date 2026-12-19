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
- ffmpeg (for the Discord bot)
- PostgreSQL
- S3-compatible object storage
- A transcription server with the OpenAI audio API (whisper.cpp, optionally behind llama-swap)
- A local or cloud language model provider (Anthropic, OpenAI, or any OpenAI-compatible server)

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
admins. It only grants admin: taking an ID out of the list leaves that user an
admin until you clear it by hand
(`UPDATE users SET is_admin = false WHERE id = '<discord id>'`).

Creating a campaign takes an admin or a user whose subscription status is
`active`. New users start at `none`, so after they sign in, an
admin sets the status of each DM who should create campaigns on the
**Admin** page. Players join campaigns a DM made and need no subscription.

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

| Variable                                            | Used by                          | Description                                                                       |
| --------------------------------------------------- | -------------------------------- | --------------------------------------------------------------------------------- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` | postgres, Docker Compose         | Creates PostgreSQL and constructs container `DATABASE_URL` values                 |
| `DATABASE_URL`                                      | db-migrate, discord, worker, web | PostgreSQL connection string                                                      |
| `DISCORD_TOKEN`                                     | discord, worker                  | Bot token; worker uses it to post completed-session links                         |
| `DISCORD_APPLICATION_ID`                            | discord, web                     | Discord application ID for commands and OAuth                                     |
| `DISCORD_CLIENT_SECRET`                             | web                              | Discord OAuth client secret                                                       |
| `SESSION_SECRET`                                    | web                              | Secret used to sign login sessions                                                |
| `SECRETS_KEY`                                       | discord, worker, web             | Encrypts AI provider API keys saved on the admin page (`openssl rand -base64 32`) |
| `ADMIN_DISCORD_IDS`                                 | web                              | Optional comma-separated Discord user IDs made admins when they sign in           |
| `ORIGIN`                                            | web, Docker Compose              | Public web origin; Compose also passes it to discord and worker as `WEB_URL`      |
| `WEB_URL`                                           | discord, worker                  | Public web origin used in Discord links; required when running locally            |
| `BODY_SIZE_LIMIT`                                   | web                              | Maximum manual-upload request size; Compose defaults it to `10G`                  |

### Audio and processing

| Variable                      | Used by              | Description                                                                                               |
| ----------------------------- | -------------------- | --------------------------------------------------------------------------------------------------------- |
| `EMPTY_CHANNEL_GRACE_SECONDS` | discord              | Seconds the voice channel may stay empty before recording ends (default: `120`)                           |
| `S3_ACCESS_KEY_ID`            | discord, worker, web | Optional static access key; omit both credentials to use the AWS provider chain                           |
| `S3_BUCKET_ARTIFACT`          | discord, worker, web | Private bucket for durable transcripts and session ledgers                                                |
| `S3_BUCKET_AUDIO`             | discord, worker, web | Private, short-lived activation-audio bucket; web uses it for manual uploads                              |
| `S3_ENDPOINT`                 | discord, worker, web | Optional shared S3-compatible endpoint; omit for AWS S3                                                   |
| `S3_FORCE_PATH_STYLE`         | discord, worker, web | Set to `true` when the storage provider requires path-style requests                                      |
| `S3_REGION`                   | discord, worker, web | Object-storage region                                                                                     |
| `S3_SECRET_ACCESS_KEY`        | discord, worker, web | Optional static secret; must be set with the access key                                                   |
| `TRANSCRIPTION_CONCURRENCY`   | worker               | Simultaneous activation transcriptions (default: `4`)                                                     |
| `PROCESSING_CONCURRENCY`      | worker               | Sessions processed concurrently by one worker (default: `2`)                                              |
| `PROCESSING_MAX_ATTEMPTS`     | worker               | Maximum attempts for a session processing step before failure (default: `13`)                             |
| `TRANSCRIPTION_MAX_ATTEMPTS`  | worker               | Maximum attempts for an activation transcription before failure (default: `12`)                           |
| `AI_OUTAGE_MAX_HOLD_HOURS`    | worker               | How long work waits for an unreachable AI provider before it fails (default: `168`, 7 days)               |
| `RECORDINGS_DIR`              | discord              | Where clips wait to be uploaded (default: `$TMPDIR/rainbot`); Compose mounts the `recordings` volume here |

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
`max` unlimited). Work that runs while a job has no model fails and can be
retried from the session page once one is set.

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
