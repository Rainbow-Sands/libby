// `pnpm dev:setup`: gets a local checkout ready to run. Safe to run again.
//
// 1. Writes a root .env from .env.example if there is none, with fresh random
//    SESSION_SECRET and SECRETS_KEY.
// 2. Gives this checkout its own Compose project and host ports (see
//    dev/stack.ts) and keeps them in .env, with DATABASE_URL and S3_ENDPOINT
//    to match. An existing .env only gains the keys it lacks.
// 3. Starts docker-compose.dev.yml (Postgres and SeaweedFS) under that project
//    and waits for both to pass their health checks. Pass --no-docker to use
//    your own services; .env is then left as it is.
// 4. Creates the audio and artifact buckets named in .env.
// 5. Runs the Drizzle and pg-boss migrations.
//
// Typechecked with @rainbot/storage, whose tsconfig includes dev/.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  PG_PORT_KEY,
  PORT_BASE_KEY,
  PROJECT_KEY,
  S3_PORT_KEY,
  isPortFree,
  mergeEnv,
  readEnv,
  resolveStack,
  stackEnv,
  type DevStack,
} from "./stack.ts";
import { composeArgs, dockerOutput, projectOwner, readDotenv, root, run } from "./tools.ts";

const envPath = `${root}/.env`;
const useDocker = !process.argv.includes("--no-docker");

function secret(): string {
  return randomBytes(32).toString("base64");
}

const example = readFileSync(`${root}/.env.example`, "utf8");
const fresh = example
  .replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${secret()}`)
  .replace(/^SECRETS_KEY=.*$/m, `SECRETS_KEY=${secret()}`);

let stack: DevStack | undefined;
let envText = readDotenv();

if (useDocker) {
  dockerOutput(["version", "--format", "{{.Server.Version}}"]);
  try {
    stack = await resolveStack({
      root,
      dotenv: readEnv(envText ?? fresh),
      shell: process.env,
      isFree: isPortFree,
      ownerOf: async (project) => projectOwner(project),
    });
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

function withStack(text: string) {
  return stack
    ? mergeEnv(text, stackEnv(stack, readEnv(text)), readEnv(example))
    : { text, added: [], replaced: [], kept: [] };
}

if (envText === undefined) {
  try {
    // "wx" fails if .env exists, so an existing file is never overwritten,
    // even by a second run racing this one.
    writeFileSync(envPath, withStack(fresh).text, { mode: 0o600, flag: "wx" });
    console.log("Wrote .env from .env.example with new SESSION_SECRET and SECRETS_KEY.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  envText = readDotenv();
} else {
  console.log("Using the existing .env.");
}

if (stack && envText !== undefined) {
  const merged = withStack(envText);
  if (merged.text !== envText) {
    // The existing file keeps its mode and every line it had, but the ones
    // listed below.
    writeFileSync(envPath, merged.text);
    envText = merged.text;
  }
  if (merged.added.length > 0) {
    console.log(`Added this checkout's dev stack to .env: ${merged.added.join(", ")}.`);
  }
  if (merged.replaced.length > 0) {
    console.log(
      `Pointed ${merged.replaced.join(" and ")} in .env at this checkout's stack; they held the shared defaults from .env.example.`,
    );
  }
  for (const key of merged.kept) {
    console.warn(
      `Warning: .env sets ${key} to something else than this checkout's stack (${stackEnv(stack, readEnv(envText))[key]}); left as it is.`,
    );
  }
}

const dotenv = readEnv(envText ?? "");
if (stack) {
  for (const key of [PROJECT_KEY, PG_PORT_KEY, S3_PORT_KEY, PORT_BASE_KEY]) {
    const shell = process.env[key];
    if (shell && dotenv[key] && shell !== dotenv[key]) {
      console.warn(
        `Warning: ${key}=${shell} in your shell is ignored; .env already sets ${key}=${dotenv[key]}. Edit .env to change it.`,
      );
    }
  }
  console.log(
    `\nThis checkout's stack: Compose project ${stack.project}, Postgres on 127.0.0.1:${stack.pgPort}, S3 on 127.0.0.1:${stack.s3Port}.`,
  );
  run("docker", composeArgs(stack.project, ["up", "-d", "--wait"]), stack);
}

// The children read the root .env too, but a variable already in the
// environment would win over it there; pass .env's own values so buckets and
// migrations land on the stack the app uses.
const childEnv: Record<string, string> = {};
for (const key of ["DATABASE_URL", "S3_ENDPOINT"]) {
  if (dotenv[key] !== undefined) childEnv[key] = dotenv[key];
}
run("pnpm", ["--filter", "@rainbot/storage", "create-buckets"], undefined, childEnv);
run("pnpm", ["--filter", "@rainbot/db", "db:migrate"], undefined, childEnv);

console.log(`
Local infrastructure is ready.${stack ? ` Stop it with pnpm dev:down.` : ""} Start the web app with:

  pnpm --filter @rainbot/web dev

then open http://localhost:5173/auth/dev to sign in as a local user (Vite
takes the next free port if 5173 is in use; it prints the address).`);
