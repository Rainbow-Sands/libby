# Development

The [quick start](../README.md#quick-start) gets a checkout running. This page
covers what it sets up and the day-to-day commands. Conventions for the code
itself are in [`AGENTS.md`](../AGENTS.md) and each `packages/*/AGENTS.md`.

## Running the services

```sh
pnpm --filter @rainbot/web dev       # http://localhost:5173
pnpm --filter @rainbot/worker dev    # transcription and recaps
pnpm --filter @rainbot/discord dev   # needs a real bot token
```

`pnpm dev` starts every package, the Discord bot included, so with the
placeholder token from `.env.example` run the web app and worker on their own
instead. The worker and the bot need ffmpeg.

All services read the root `.env`.

## What `pnpm dev:setup` does

It is safe to run again. It:

1. copies `.env.example` to `.env` if there is none, with fresh random
   `SESSION_SECRET` and `SECRETS_KEY`;
2. gives this checkout its own Docker Compose project and host ports, kept in
   `.env` (see below);
3. starts PostgreSQL 16 and SeaweedFS (S3-compatible storage) from
   `docker-compose.dev.yml` and waits for both to be healthy;
4. creates the `S3_BUCKET_AUDIO` and `S3_BUCKET_ARTIFACT` buckets;
5. runs the Drizzle and pg-boss migrations.

`pnpm dev:down` stops this checkout's containers and keeps their data;
`pnpm dev:down --volumes` also deletes it. Run it with `--volumes` when you are
done with a checkout, and before you delete its folder: the volumes outlive
the folder, and `dev:down` only works from the checkout that owns them. For
data you want to keep, go back to a checkout that already has a stack instead
of leaving a new one behind each time. To use your own Postgres and
storage, point `.env` at them and run `pnpm dev:setup --no-docker`, which
leaves `.env` as it is.

After changing `packages/db/src/schema.ts`, run
`pnpm --filter @rainbot/db db:generate`, then
`pnpm --filter @rainbot/db db:migrate`. See
[`packages/db/AGENTS.md`](../packages/db/AGENTS.md).

## One stack per checkout

Each checkout (a clone or a git worktree) runs its own Postgres and SeaweedFS,
so several can run side by side. On its first run `pnpm dev:setup` picks these
and writes them into `.env`:

| Key                 | Default                                                |
| ------------------- | ------------------------------------------------------ |
| `LIBBY_DEV_PROJECT` | `libby-dev-<folder>`, from the checkout's folder name  |
| `LIBBY_DEV_PG_PORT` | A free port from 20000 to 31999, derived from the path |
| `LIBBY_DEV_S3_PORT` | The port after it                                      |
| `DATABASE_URL`      | `postgresql://…@localhost:<LIBBY_DEV_PG_PORT>/…`       |
| `S3_ENDPOINT`       | `http://localhost:<LIBBY_DEV_S3_PORT>`                 |

Later runs reuse what `.env` holds. An older `.env` gains only the missing
keys; `DATABASE_URL` and `S3_ENDPOINT` change only while they still hold the
`.env.example` defaults (ports 5432 and 8333), and `dev:setup` says which keys
it added or changed. To choose the values yourself, set
`LIBBY_DEV_PROJECT`, `LIBBY_DEV_PG_PORT` and `LIBBY_DEV_S3_PORT`, or
`LIBBY_DEV_PORT_BASE` (Postgres on the base port, S3 on the next), in `.env`
or in the shell for the first run; once `.env` has a value, edit it there.
Don't set `COMPOSE_PROJECT_NAME` in `.env`;
it would also rename the production and test projects.

The stack's volumes carry a `dev.libby.checkout` label naming the checkout's
folder. `dev:setup` refuses to start a project labelled for another folder,
and `dev:down` only stops a project labelled for this one. If two checkouts
share a folder name, the second project name gets a short hash of the path.
If the stack fails to start (say a port was taken), the ports aren't saved,
so the next run picks again.

When you copy `.env` into another checkout, delete the `LIBBY_DEV_*` lines
(and `DATABASE_URL` and `S3_ENDPOINT` if they point at the first checkout's
ports) first; otherwise `dev:setup` stops and tells you to.

Stacks from before per-checkout projects belong to the shared project
`libby-dev`. Once no checkout uses it, stop it with
`docker compose -p libby-dev -f docker-compose.dev.yml down`; add `--volumes`
to delete its data too.

Vite takes the next free port when 5173 is busy. `ORIGIN` and `WEB_URL` still
say 5173, which only matters for Discord login and the links the worker posts
to Discord.

Stacks created before SeaweedFS preallocation was turned off hold about 7 GB
per bucket even when nearly empty. To get that space back, delete the stack with
`pnpm dev:down --volumes` and run `pnpm dev:setup` again.

## Dev sign-in

`/auth/dev` signs you in as any local user without Discord, with the same
session cookie a Discord login gets. It can create the user, give them free
access (so they can create campaigns), and make them a site admin (to set up
AI providers). Existing users are listed to sign in as with one click. While
it is on, every page shows a "Dev sign-in is on" banner.

It is on only when `NODE_ENV=development` (which `vite dev` sets) and
`LIBBY_DEV_LOGIN=1` both hold. Otherwise `/auth/dev` answers 404. The Docker
image's `vite build` compiles it out, and `docker-compose.yml` doesn't pass
`LIBBY_DEV_LOGIN` on.

## What needs real credentials

| Part                | Runs with `.env.example`? | Needs                                                        |
| ------------------- | ------------------------- | ------------------------------------------------------------ |
| Web app             | Yes                       | Nothing more; sign in at `/auth/dev`                         |
| Worker              | Yes                       | An AI provider under **Admin › AI providers**                |
| Transcription       | No                        | A local whisper.cpp server (or any OpenAI-compatible one)    |
| Speaker detection   | No                        | A local audio.cpp server; only for single-microphone uploads |
| Discord bot         | No                        | A bot token, application ID and a server to record in        |
| Log in with Discord | No                        | `DISCORD_APPLICATION_ID` and `DISCORD_CLIENT_SECRET`         |

The worker starts with the placeholder `DISCORD_TOKEN`. It uses the token only
to post session links to the Discord channel a recording started in, and
uploaded sessions have none.

## Checks

```sh
pnpm lint && pnpm format     # oxlint, oxfmt (lint:fix, format:fix to apply)
pnpm typecheck
pnpm check:migrations        # migration clashes and schema drift
pnpm test                    # unit tests, no database needed
pnpm test:db:up && pnpm test:db   # Postgres-backed tests; test:db:down stops it
```

The database tests are described in [`AGENTS.md`](../AGENTS.md#database-tests).

## Evaluating recaps

`packages/worker/eval/` runs the real recap pipeline over synthetic sessions
without a database, so a prompt or model change can show before-and-after
output:

```sh
pnpm --filter @rainbot/worker eval --kind openai-compatible \
  --base-url http://localhost:8080/v1 --model <model> --name my-change
pnpm --filter @rainbot/worker eval:compare eval/runs/baseline eval/runs/my-change
```

See [`packages/worker/eval/README.md`](../packages/worker/eval/README.md) for
the fixtures, the checks and `eval:ask`.
