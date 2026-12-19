// Process and Docker helpers shared by dev/setup.ts and dev/down.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PG_PORT_KEY,
  PROJECT_KEY,
  S3_PORT_KEY,
  type DevStack,
  type ProjectOwner,
} from "./stack.ts";

/** This checkout's root folder, without a trailing slash. */
export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** The root .env's text, or undefined when there is none. */
export function readDotenv(): string | undefined {
  try {
    return readFileSync(`${root}/.env`, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** docker compose arguments for this checkout's project; -p wins over COMPOSE_PROJECT_NAME. */
export function composeArgs(project: string, args: string[]): string[] {
  return ["compose", "-p", project, "-f", "docker-compose.dev.yml", ...args];
}

/**
 * Runs a command in the checkout and exits with its status if it fails. With
 * a stack, Compose sees its project and ports even when the shell sets others.
 */
export function run(
  command: string,
  args: string[],
  stack?: DevStack,
  extraEnv: Record<string, string> = {},
): void {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  if (stack) {
    env[PROJECT_KEY] = stack.project;
    env[PG_PORT_KEY] = String(stack.pgPort);
    env[S3_PORT_KEY] = String(stack.s3Port);
  }
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`\n${command} ${args.join(" ")} failed (exit ${result.status}).`);
    process.exit(result.status ?? 1);
  }
}

/** A docker command's standard output; exits with a short message if Docker can't run it. */
export function dockerOutput(args: string[]): string {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    console.error(
      `docker ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}\nIs Docker running? Use --no-docker to bring your own Postgres and storage.`,
    );
    process.exit(1);
  }
  return result.stdout;
}

/** The folders a Compose project's containers were started from, and whether it has volumes. */
export function projectState(project: string): { folders: string[]; volumes: boolean } {
  const label = `label=com.docker.compose.project=${project}`;
  const folders = dockerOutput([
    "ps",
    "--all",
    "--filter",
    label,
    "--format",
    '{{.Label "com.docker.compose.project.working_dir"}}',
  ])
    .split("\n")
    .filter(Boolean)
    .map((folder) => resolve(folder));
  const volumes = dockerOutput(["volume", "ls", "--quiet", "--filter", label]).trim() !== "";
  return { folders, volumes };
}

/**
 * Whether a Compose project already exists, and whether it was started from
 * this checkout. Volumes left by `down` carry no folder, so a project with
 * volumes but no containers counts as another checkout's.
 */
export function projectOwner(project: string): ProjectOwner {
  const { folders, volumes } = projectState(project);
  if (folders.length > 0) return folders.every((folder) => folder === root) ? "this" : "other";
  return volumes ? "other" : "none";
}
