// `pnpm dev:setup`: gets a local checkout ready to run. Safe to run again.
//
// 1. Writes a root .env from .env.example if there is none, with fresh random
//    SESSION_SECRET and SECRETS_KEY.
// 2. Starts docker-compose.dev.yml (Postgres and SeaweedFS) and waits for both
//    to pass their health checks. Pass --no-docker to use your own services.
// 3. Creates the audio and artifact buckets named in .env.
// 4. Runs the Drizzle and pg-boss migrations.
//
// Typechecked with @rainbot/storage, whose tsconfig includes dev/.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const envPath = `${root}.env`;
const useDocker = !process.argv.includes("--no-docker");

function secret(): string {
  return randomBytes(32).toString("base64");
}

function run(command: string, args: string[]): void {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`\n${command} ${args.join(" ")} failed (exit ${result.status}).`);
    process.exit(result.status ?? 1);
  }
}

const env = readFileSync(`${root}.env.example`, "utf8")
  .replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${secret()}`)
  .replace(/^SECRETS_KEY=.*$/m, `SECRETS_KEY=${secret()}`);
try {
  // "wx" fails if .env exists, so an existing file is never overwritten,
  // even by a second run racing this one.
  writeFileSync(envPath, env, { mode: 0o600, flag: "wx" });
  console.log("Wrote .env from .env.example with new SESSION_SECRET and SECRETS_KEY.");
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  console.log("Using the existing .env.");
}

if (useDocker) {
  // -p pins the project, whatever COMPOSE_PROJECT_NAME says.
  run("docker", [
    "compose",
    "-p",
    "libby-dev",
    "-f",
    "docker-compose.dev.yml",
    "up",
    "-d",
    "--wait",
  ]);
}
run("pnpm", ["--filter", "@rainbot/storage", "create-buckets"]);
run("pnpm", ["--filter", "@rainbot/db", "db:migrate"]);

console.log(`
Local infrastructure is ready. Start the web app with:

  pnpm --filter @rainbot/web dev

then open http://localhost:5173/auth/dev to sign in as a local user.`);
