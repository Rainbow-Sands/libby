# AGENTS.md

Guidance for AI agents working in this repository. Package-specific notes live in
each `packages/*/AGENTS.md`.

## What this is

**rainbot-sands** is a Discord bot that records tabletop RPG sessions, transcribes
them with whisper.cpp, and generates summaries/recaps/titles with local or cloud
models. pg-boss owns the durable queue in PostgreSQL alongside the processing
state, S3-compatible object storage holds activation audio, and a SvelteKit web
app displays results.

## Architecture / data flow

```
Discord voice ──/start──▶ Postgres session + processing run
   │  per voice activation
   │  ogg/opus clip ──▶ private S3 ──▶ pg-boss transcribe job ──▶ live snippet
   │                                                        │
   └──/stop or empty channel────────────────────────────────┘
                                                            ▼
                         aggregate ▶ session ledger ▶ recap ▶ title
                             │              │            ▼
                             └──── private artifact S3 + Postgres metadata
                                                   └──▶ SvelteKit web app
```

- The **discord** bot records audio; every activation is registered in Postgres
  before recording and uploaded after its file closes.
- The **worker** package consumes pg-boss jobs as clips become available, then
  advances post-session aggregation and inference with bounded concurrency.
- The **db** package is the single source of truth for the schema and all queries.
- The **web** app reads the same database and streams completed segment
  transcripts to active session pages with SSE.

## Monorepo layout

pnpm workspace; packages depend on each other via `workspace:*`.

| Package            | Role                                                              |
| ------------------ | ----------------------------------------------------------------- |
| `@rainbot/db`      | Drizzle schema + Postgres client + queries                        |
| `@rainbot/discord` | Discord bot, voice recording, session recovery                    |
| `@rainbot/storage` | S3-compatible object access and artifact validation               |
| `@rainbot/worker`  | Postgres session worker: transcribe, aggregate, inference, notify |
| `@rainbot/web`     | SvelteKit frontend (Discord OAuth)                                |

## Runtime & tooling — read before writing code

- **Node.js 24 runs TypeScript natively.** There is **no build step** for `db`,
  `discord`, `storage`, and `worker` — `node` executes `.ts` files directly. Do not add
  tsx/ts-node/esbuild for these.
- **Imports must use explicit `.ts` extensions** (`./env.ts`, `../types.ts`).
  This is required by the bundler-style resolution; omitting it breaks at runtime.
- **Lint/format is oxc, not eslint/prettier:** `pnpm lint`, `pnpm lint:fix`,
  `pnpm format`, `pnpm format:fix`.
- **Typecheck a package:** `pnpm --filter @rainbot/<pkg> exec tsc --noEmit`.
  The web app uses `pnpm --filter @rainbot/web check` (svelte-check) instead.
- **Typecheck everything:** `pnpm typecheck` (runs each package's `typecheck`
  script; CI runs this too).
- **Check migrations:** `pnpm check:migrations` (CI runs this too) fails when
  two migrations share a number or a parent snapshot, the snapshot chain or
  `_journal.json` no longer matches the SQL files, or `schema.ts` changed
  without a migration. It needs no database. When a parallel PR merged a
  migration first, drop yours (SQL, snapshot, journal entry), rebase, and run
  `db:generate` again. See `packages/db/AGENTS.md`.
- Match the surrounding code style; strict TS is on across the workspace.

## Common commands

```sh
pnpm install
pnpm dev:setup                        # this checkout's Postgres + S3 (docs/development.md)
pnpm dev:down --volumes               # stop them and delete their data
pnpm dev                              # run all package dev scripts (recursive)
pnpm --filter @rainbot/discord dev    # one service (node --env-file --watch)
pnpm --filter @rainbot/worker dev
pnpm --filter @rainbot/web dev
pnpm --filter @rainbot/db db:generate # after editing schema.ts
pnpm --filter @rainbot/db db:migrate
pnpm check:migrations                 # migration clashes and schema drift
pnpm test                             # unit tests, no database needed
pnpm test:db:up && pnpm test:db       # Postgres-backed tests (see below)
```

## Clean up dev environments

If you start a dev or test environment, tear it down with its data before you
finish: `pnpm dev:down --volumes` for `pnpm dev:setup`, `pnpm test:db:down`
for `pnpm test:db:up`, and `docker rm -fv` for containers you started by hand (plus `docker volume rm`
for any named volumes they used).
If you need data that lasts, reuse one of the few long-lived environments
(work in the checkout that owns it) instead of leaving a new one behind.

## Database tests

`packages/db/src/*.db.test.ts` run against a real Postgres, with the
Drizzle and pg-boss migrations applied. `pnpm test` leaves them out, so the
unit tests stay fast and need nothing running.

- `pnpm test:db:up` starts Postgres 16 (the version `docker-compose.yml` runs)
  on port 55432 from `docker-compose.test.yml`, in memory. `pnpm test:db`
  runs the tests; `pnpm test:db:down` stops it.
- To use another server, set `TEST_DATABASE_URL` to a URL whose user may
  create databases. The tests only create and drop `libby_test_*` databases.
- One template database is migrated per run, each test file gets its own copy
  (so files run in parallel), and every test starts with empty tables and an
  empty job queue. Build rows with `src/testing/fixtures.ts`, which goes
  through the application's own functions, and read queued jobs from
  `pgboss.job` with its `jobs()` helper.
- CI runs them in the "Database tests" job with a `postgres:16` service.

## Environment

One **root `.env`** holds all dev variables. Dev scripts load it with
`node --env-file=../../.env`; the web app's `vite.config.ts` and drizzle config
call `loadEnvFile` on it. Each service asserts its own required vars at import
time (see each package's `env.ts` / `lib/server/env.ts`) — follow that pattern
when adding a variable. The full table is in `docs/deployment.md`.

## Deployment

`docker-compose.yml` runs everything from prebuilt GHCR images. The
`.github/workflows/deploy.yml` matrix builds one image per package. `db-migrate`
runs Drizzle and pg-boss migrations before application services start. External
dependencies: PostgreSQL, S3-compatible object storage, whisper.cpp server, an optional
local/cloud language model provider, and ffmpeg (in the discord and worker images).
Speaker detection for single-microphone uploads is another AI job, served by
the admin's provider (audio.cpp, usually behind llama-swap); see `docs/ai-providers.md`.

## Cross-cutting conventions

- **Idempotency:** pg-boss jobs can expire, retry, or be redelivered. Conditional
  DB transitions make every processing step safe to repeat.
- **No private text in the log.** The bot, the worker and the web app call `keepLogPrivate()`
  (`@rainbot/db`) first, which prints errors without their own fields: those hold a query's
  parameters. Pass the error itself to `console.error`, never `error.message` or
  `${error}` of one that may come from the database.
- **Don't commit secrets.** `.env` and `media/` are gitignored.
- **Only commit/push when asked.** If asked, branch off `main` first.
