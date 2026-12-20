# Libby

Libby is a librarian for tabletop RPG groups. She sits in on your D&D sessions
in Discord, records them, transcribes them, writes the recap, and keeps a wiki
of your campaign's world up to date as the story goes on. Players can ask her
about anything that happened, in the web app or in Discord. Libby is both the
app and its mascot.

Everything can run on your own machine: speech-to-text, speaker detection and
the language model can all be local models, so no third-party account or token
is needed. Cloud providers (Anthropic, OpenAI, OpenRouter) work too.

## How it works

```
Discord voice ──/start──▶ Discord bot ──clips──▶ S3 storage
                               │                    │
                               ▼                    ▼
                           Postgres ◀──jobs──▶ worker ──▶ AI models (llama-swap,
                               ▲                          or a cloud provider)
                               │
                           web app ◀── players, admins, uploads
```

- **Discord bot** (`@rainbot/discord`): joins a voice channel on `/start`,
  saves each speaker's audio as short clips, and answers questions when
  mentioned.
- **Worker** (`@rainbot/worker`): transcribes clips as they arrive, then writes
  the session ledger, recap and title, and updates the campaign's world wiki.
- **Web app** (`@rainbot/web`, SvelteKit): campaigns, sessions, live
  transcripts, the world wiki, Ask Libby, audio uploads, and the admin pages.
- **PostgreSQL** holds all state and the job queue (pg-boss).
  `@rainbot/db` owns the schema and queries.
- **S3-compatible storage** (`@rainbot/storage`) holds audio and transcripts.
- **AI models** are set by an admin in the web app. Locally this is usually
  [llama-swap](https://github.com/mostlygeek/llama-swap) serving whisper.cpp
  for transcription, a llama.cpp model for recaps, and audio.cpp for speaker
  detection.

## Quick start

You need Node.js 24, pnpm 12 and Docker with Compose v2. No Discord
application or cloud account is needed.

```sh
pnpm install
pnpm dev:setup                  # .env, Postgres, S3 storage, migrations
pnpm --filter @rainbot/web dev
```

Open <http://localhost:5173/auth/dev>, type a name, tick **Site admin**, and
press **Sign in**.

To process sessions, start the worker in a second terminal:

```sh
pnpm --filter @rainbot/worker dev
```

Then, in the web app:

1. Under **Admin › AI providers**, add an OpenAI-compatible provider (for
   example llama-swap at `http://localhost:8080/v1`; no key needed) and pick a
   model for each job. See [AI providers](docs/ai-providers.md).
2. Create a campaign and upload a recording on its **Upload a session** page.

Recording live from Discord needs a bot of your own; see
[Discord bot](docs/discord-bot.md).

## Documentation

- [Development](docs/development.md): the local stack, dev sign-in, tests and
  the recap eval.
- [AI providers](docs/ai-providers.md): models, llama-swap, speaker detection,
  and what happens when a provider is down or slow.
- [Discord bot](docs/discord-bot.md): creating the application, permissions,
  commands, and asking Libby in Discord.
- [Deployment](docs/deployment.md): Docker Compose, admins, storage, and every
  environment variable.
- [DM access and billing](docs/billing.md): who can run a campaign, and the
  optional Paddle billing.
- [`AGENTS.md`](AGENTS.md): conventions for working in the code.
