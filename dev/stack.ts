// The per-workspace local dev stack: which Compose project and host ports a
// checkout uses, and how they are kept in its root .env. Several checkouts on
// one machine (one per agent or branch) each get their own Postgres and
// SeaweedFS this way, and `pnpm dev:down` only ever stops its own.
//
// Used by dev/setup.ts and dev/down.ts; the pure parts are tested in
// dev/stack.test.ts (run with @rainbot/storage's tests).
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { basename } from "node:path";
import { parseEnv } from "node:util";

export const PROJECT_KEY = "LIBBY_DEV_PROJECT";
export const PG_PORT_KEY = "LIBBY_DEV_PG_PORT";
export const S3_PORT_KEY = "LIBBY_DEV_S3_PORT";
export const PORT_BASE_KEY = "LIBBY_DEV_PORT_BASE";

/** Where derived port pairs live: below Linux's ephemeral range (32768+). */
export const PORT_RANGE = { first: 20000, last: 31999 } as const;
const SLOTS = Math.floor((PORT_RANGE.last - PORT_RANGE.first + 1) / 2);

export interface DevStack {
  project: string;
  pgPort: number;
  s3Port: number;
}

export type Env = Record<string, string | undefined>;

export function readEnv(text: string): Record<string, string> {
  return parseEnv(text) as Record<string, string>;
}

function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 6);
}

/** A Compose project name may hold only a-z, 0-9, _ and -, and start with a letter or digit. */
export function isValidProjectName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(name);
}

/** libby-dev-<folder>, with the folder name cut down to what Compose accepts. */
export function projectNameFor(folder: string): string {
  const slug = folder
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 40)
    .replace(/[-_]+$/, "");
  return slug ? `libby-dev-${slug}` : "libby-dev-workspace";
}

/** The fallback name when another checkout already owns projectNameFor(folder). */
export function hashedProjectNameFor(root: string): string {
  return `${projectNameFor(basename(root))}-${shortHash(root)}`;
}

/**
 * The label on a stack's volumes that records which checkout created them.
 * Volumes outlive `pnpm dev:down`, so the record stays while the data does.
 * The dev scripts set it from LIBBY_DEV_ROOT.
 */
export const CHECKOUT_LABEL = "dev.libby.checkout";
export const ROOT_KEY = "LIBBY_DEV_ROOT";

export type ProjectOwner =
  | { kind: "none" }
  | { kind: "this" }
  | { kind: "other"; folder: string }
  | { kind: "unknown" };

export interface ProjectState {
  /** The folder each of the project's containers was started from. */
  containers: string[];
  /** Each of the project's volumes' CHECKOUT_LABEL, "" when it has none. */
  volumes: string[];
}

/**
 * Who owns a Compose project. It is this checkout's only when every volume
 * is labelled with this checkout's folder and every container was started
 * from it; a volume without the label, or containers without volumes, prove
 * nothing, so the owner is unknown.
 */
export function ownerFrom(state: ProjectState, root: string): ProjectOwner {
  const { containers, volumes } = state;
  if (containers.length === 0 && volumes.length === 0) return { kind: "none" };
  const other = [...volumes, ...containers].find((folder) => folder !== "" && folder !== root);
  if (other !== undefined) return { kind: "other", folder: other };
  if (volumes.length === 0 || volumes.includes("")) return { kind: "unknown" };
  return { kind: "this" };
}

/** Why this checkout may not use a project it doesn't own, and what to do instead. */
export function notOwnedMessage(project: string, owner: ProjectOwner, root: string): string {
  const whose =
    owner.kind === "other"
      ? `belongs to the checkout at ${owner.folder}, not this one (${root})`
      : `already exists, and nothing shows that this checkout (${root}) created it: its volumes don't carry the ${CHECKOUT_LABEL} label`;
  return [
    `Compose project ${project} ${whose}, so Libby's dev scripts leave it alone.`,
    `If this .env was copied from another checkout, delete its ${PROJECT_KEY}, ${PG_PORT_KEY} and ${S3_PORT_KEY} lines, and DATABASE_URL and S3_ENDPOINT if they point at that stack, then run pnpm dev:setup again to get a stack of this checkout's own.`,
    `Or set ${PROJECT_KEY} in .env to a new name.`,
  ].join("\n");
}

/**
 * libby-dev-<folder>, unless that project exists and isn't this checkout's
 * (another checkout with the same folder name has it); then the name also
 * carries a hash of this checkout's full path.
 */
export async function chooseProjectName(
  root: string,
  ownerOf: (project: string) => Promise<ProjectOwner>,
): Promise<string> {
  const plain = projectNameFor(basename(root));
  const { kind } = await ownerOf(plain);
  return kind === "none" || kind === "this" ? plain : hashedProjectNameFor(root);
}

/** The first port of this key's pair: deterministic, even, inside PORT_RANGE. */
export function derivedBasePort(key: string): number {
  const slot = createHash("sha256").update(key).digest().readUInt32BE(0) % SLOTS;
  return PORT_RANGE.first + slot * 2;
}

/**
 * The derived pair for this key, or the next pair up (wrapping inside
 * PORT_RANGE) whose two ports are both free.
 */
export async function choosePorts(
  key: string,
  isFree: (port: number) => Promise<boolean>,
  attempts = 100,
): Promise<{ pgPort: number; s3Port: number }> {
  const start = (derivedBasePort(key) - PORT_RANGE.first) / 2;
  for (let i = 0; i < attempts; i++) {
    const pgPort = PORT_RANGE.first + ((start + i) % SLOTS) * 2;
    const s3Port = pgPort + 1;
    if ((await isFree(pgPort)) && (await isFree(s3Port))) return { pgPort, s3Port };
  }
  throw new Error(
    `No free pair of ports found after ${attempts} tries; set ${PORT_BASE_KEY} in .env.`,
  );
}

/** Whether nothing listens on this port on 127.0.0.1, where the dev stack binds. */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

export function parsePort(key: string, value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${key}=${value} is not a port number (1-65535).`);
  }
  return port;
}

export interface ResolveOptions {
  /** This checkout's root folder (absolute). */
  root: string;
  /** The current .env's values; empty when there is none yet. */
  dotenv: Record<string, string>;
  /** The shell environment, for overrides of values .env doesn't hold yet. */
  shell: Env;
  isFree: (port: number) => Promise<boolean>;
  ownerOf: (project: string) => Promise<ProjectOwner>;
}

/**
 * This checkout's stack. A value already in .env always wins, so a checkout
 * keeps its stack from run to run. Otherwise LIBBY_DEV_PROJECT,
 * LIBBY_DEV_PG_PORT and LIBBY_DEV_S3_PORT (or LIBBY_DEV_PORT_BASE, giving base
 * and base + 1) from the shell or .env decide, and failing those a name from
 * the folder and a free pair of ports derived from it. A project that exists
 * and isn't provably this checkout's is refused, wherever its name came from.
 */
export async function resolveStack(options: ResolveOptions): Promise<DevStack> {
  const { root, dotenv, shell } = options;
  const pick = (key: string) => dotenv[key] || shell[key] || undefined;

  const project = pick(PROJECT_KEY) ?? (await chooseProjectName(root, options.ownerOf));
  if (!isValidProjectName(project)) {
    throw new Error(
      `${PROJECT_KEY}=${project} isn't a Compose project name: use a-z, 0-9, _ and -, starting with a letter or digit.`,
    );
  }
  const owner = await options.ownerOf(project);
  if (owner.kind === "other" || owner.kind === "unknown") {
    throw new Error(notOwnedMessage(project, owner, root));
  }

  const base = pick(PORT_BASE_KEY);
  const basePort = base === undefined ? undefined : parsePort(PORT_BASE_KEY, base);
  const pg = pick(PG_PORT_KEY);
  const s3 = pick(S3_PORT_KEY);
  let pgPort = pg === undefined ? basePort : parsePort(PG_PORT_KEY, pg);
  let s3Port =
    s3 === undefined
      ? basePort === undefined
        ? undefined
        : basePort + 1
      : parsePort(S3_PORT_KEY, s3);
  if (pgPort === undefined || s3Port === undefined) {
    const free = await choosePorts(
      root,
      async (port) => port !== pgPort && port !== s3Port && (await options.isFree(port)),
    );
    pgPort ??= free.pgPort;
    s3Port ??= free.s3Port;
  }
  if (pgPort === s3Port) throw new Error(`Postgres and S3 can't share port ${pgPort}.`);
  return { project, pgPort, s3Port };
}

/** The .env values that point a checkout at its stack. */
export function stackEnv(stack: DevStack, dotenv: Record<string, string>): Record<string, string> {
  const user = dotenv.POSTGRES_USER || "rainbot";
  const password = dotenv.POSTGRES_PASSWORD || "change-me";
  const db = dotenv.POSTGRES_DB || "rainbot";
  return {
    [PROJECT_KEY]: stack.project,
    [PG_PORT_KEY]: String(stack.pgPort),
    [S3_PORT_KEY]: String(stack.s3Port),
    DATABASE_URL: `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@localhost:${stack.pgPort}/${encodeURIComponent(db)}`,
    S3_ENDPOINT: `http://localhost:${stack.s3Port}`,
  };
}

export interface MergeResult {
  text: string;
  /** Keys .env didn't set and now does. */
  added: string[];
  /** Keys whose .env.example placeholder was swapped for this stack's value. */
  replaced: string[];
  /** Keys .env sets to something else, left as they are. */
  kept: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Puts `values` into the .env text without touching anything the person set:
 * a missing key is added (in place of its empty commented-out `# KEY=` line
 * when there is one, else at the end); a key still holding its .env.example value
 * (`placeholders`), such as the shared DATABASE_URL on port 5432, is
 * replaced; any other value is kept.
 */
export function mergeEnv(
  text: string,
  values: Record<string, string>,
  placeholders: Record<string, string>,
): MergeResult {
  const current = readEnv(text);
  const lines = text.split("\n");
  const result: MergeResult = { text, added: [], replaced: [], kept: [] };
  const appended: string[] = [];

  for (const [key, value] of Object.entries(values)) {
    const k = escapeRegExp(key);
    const active = new RegExp(`^\\s*(?:export\\s+)?${k}\\s*=`);
    if (key in current) {
      if (current[key] === value) continue;
      if (placeholders[key] !== undefined && current[key] === placeholders[key]) {
        // parseEnv keeps a key's last line, so that is the one in effect.
        const index = lines.findLastIndex((line) => active.test(line));
        lines[index] = `${key}=${value}`;
        result.replaced.push(key);
      } else {
        result.kept.push(key);
      }
      continue;
    }
    // Only an empty placeholder such as `# LIBBY_DEV_PROJECT=` is filled in;
    // a commented-out value someone kept stays.
    const commented = lines.findIndex((line) => new RegExp(`^\\s*#\\s*${k}\\s*=\\s*$`).test(line));
    if (commented === -1) appended.push(`${key}=${value}`);
    else lines[commented] = `${key}=${value}`;
    result.added.push(key);
  }

  if (appended.length > 0) {
    while (lines.length > 0 && lines.at(-1) === "") lines.pop();
    lines.push(
      "",
      "# Local dev stack for this checkout, added by `pnpm dev:setup`.",
      ...appended,
      "",
    );
  }
  result.text = lines.join("\n");
  return result;
}
