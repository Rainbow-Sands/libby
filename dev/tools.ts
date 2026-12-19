// Process and Docker helpers shared by dev/setup.ts and dev/down.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHECKOUT_LABEL,
  PG_PORT_KEY,
  PROJECT_KEY,
  ROOT_KEY,
  S3_PORT_KEY,
  ownerFrom,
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
 * Runs a command in the checkout and says whether it succeeded. With a stack,
 * Compose sees its project and ports even when the shell sets others, and
 * labels the volumes it creates with this checkout's folder.
 */
export function tryRun(
  command: string,
  args: string[],
  stack?: DevStack,
  extraEnv: Record<string, string> = {},
): boolean {
  console.log(`\n$ ${command} ${args.join(" ")}`);
  const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv };
  if (stack) {
    env[PROJECT_KEY] = stack.project;
    env[PG_PORT_KEY] = String(stack.pgPort);
    env[S3_PORT_KEY] = String(stack.s3Port);
    env[ROOT_KEY] = root;
  }
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  console.error(`\n${command} ${args.join(" ")} failed (exit ${result.status}).`);
  return false;
}

/** tryRun, exiting when the command fails. */
export function run(
  command: string,
  args: string[],
  stack?: DevStack,
  extraEnv: Record<string, string> = {},
): void {
  if (!tryRun(command, args, stack, extraEnv)) process.exit(1);
}

/** A docker command's standard output; exits with a short message if Docker can't run it. */
export function dockerOutput(args: string[], hint = "Is Docker running?"): string {
  const result = spawnSync("docker", args, { encoding: "utf8" });
  if (result.error || result.status !== 0) {
    console.error(
      `docker ${args.join(" ")} failed: ${result.error?.message ?? result.stderr.trim()}\n${hint}`,
    );
    process.exit(1);
  }
  return result.stdout;
}

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim() !== "");
}

/** Who owns a Compose project, from its containers' folders and its volumes' labels. */
export function projectOwner(project: string): ProjectOwner {
  const label = `label=com.docker.compose.project=${project}`;
  const containers = lines(
    dockerOutput([
      "ps",
      "--all",
      "--filter",
      label,
      "--format",
      '{{.Label "com.docker.compose.project.working_dir"}}',
    ]),
  ).map((folder) => resolve(folder));
  // A volume without the label prints an empty line; keep it as "".
  const volumes = dockerOutput([
    "volume",
    "ls",
    "--filter",
    label,
    "--format",
    `{{.Name}}\t{{.Label "${CHECKOUT_LABEL}"}}`,
  ])
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const folder = line.split("\t")[1]?.trim() ?? "";
      return folder === "" ? "" : resolve(folder);
    });
  return ownerFrom({ containers, volumes }, root);
}

/**
 * Host ports any container on this machine publishes, stopped ones included:
 * a stopped stack's ports look free to a probe but are taken again when it
 * starts.
 */
export function publishedPorts(): Set<number> {
  const ports = new Set<number>();
  const ids = lines(dockerOutput(["ps", "--all", "--quiet"]));
  if (ids.length === 0) return ports;
  // A container removed since `ps` only makes inspect fail for that one; the
  // rest still print.
  const inspected = spawnSync(
    "docker",
    ["inspect", "--format", "{{json .HostConfig.PortBindings}}", ...ids],
    { encoding: "utf8" },
  );
  const bindings = lines(inspected.stdout ?? "");
  for (const line of bindings) {
    const parsed = JSON.parse(line) as Record<string, { HostPort?: string }[] | null> | null;
    for (const list of Object.values(parsed ?? {})) {
      for (const binding of list ?? []) {
        const port = Number(binding.HostPort);
        if (Number.isInteger(port) && port > 0) ports.add(port);
      }
    }
  }
  return ports;
}
