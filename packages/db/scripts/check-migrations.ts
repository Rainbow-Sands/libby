// Catches migration clashes between parallel pull requests before they merge:
// two migrations taking the same number, a snapshot chain that forks or
// breaks, a journal that no longer matches the SQL files, and a schema.ts
// changed without a migration. Runs without a database.
//
//   node scripts/check-migrations.ts [--dir drizzle] [--schema src/schema.ts]

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

/** The prevId drizzle-kit gives the first snapshot. */
export const ROOT_SNAPSHOT_ID = "00000000-0000-0000-0000-000000000000";

const SQL_FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const SNAPSHOT_FILE = /^(\d{4})_snapshot\.json$/;

type Snapshot = { file: string; number: number; id: unknown; prevId: unknown };
type JournalEntry = { idx?: unknown; tag?: unknown; when?: unknown };

function readJson(path: string, problems: string[]): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    problems.push(`${path} is not readable JSON: ${(error as Error).message}`);
    return undefined;
  }
}

function duplicates<T>(values: T[]): T[] {
  const seen = new Set<T>();
  const repeated = new Set<T>();
  for (const value of values) (seen.has(value) ? repeated : seen).add(value);
  return [...repeated];
}

/**
 * Checks the structure of a drizzle migrations folder: numbering, the
 * snapshot id/prevId chain and the journal. Returns one message per problem.
 */
export function checkMigrationFiles(dir: string): string[] {
  const problems: string[] = [];
  const metaDir = join(dir, "meta");

  // SQL files: NNNN_name.sql, one per number, numbered 0000 upwards with no gaps.
  const sqlFiles = readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .toSorted();
  const sql: { file: string; number: number; tag: string }[] = [];
  for (const file of sqlFiles) {
    const match = SQL_FILE.exec(file);
    if (!match) {
      problems.push(`${file} is not named NNNN_name.sql`);
      continue;
    }
    sql.push({ file, number: Number(match[1]), tag: basename(file, ".sql") });
  }
  for (const number of duplicates(sql.map((entry) => entry.number))) {
    const files = sql.filter((entry) => entry.number === number).map((entry) => entry.file);
    problems.push(
      `Migration number ${String(number).padStart(4, "0")} is used by more than one SQL file: ${files.join(", ")}. Regenerate one of them on top of the other.`,
    );
  }
  const numbers = [...new Set(sql.map((entry) => entry.number))];
  numbers.forEach((number, index) => {
    if (number !== index) {
      problems.push(
        `Migration numbers skip from ${index - 1} to ${number}; expected ${String(index).padStart(4, "0")}.`,
      );
    }
  });

  // Snapshots: one per SQL file, chained id -> prevId with no forks.
  const snapshots: Snapshot[] = [];
  for (const file of readdirSync(metaDir).toSorted()) {
    if (file === "_journal.json") continue;
    const match = SNAPSHOT_FILE.exec(file);
    if (!match) {
      problems.push(`meta/${file} is not named NNNN_snapshot.json`);
      continue;
    }
    const json = readJson(join(metaDir, file), problems) as
      | { id?: unknown; prevId?: unknown }
      | undefined;
    if (!json) continue;
    snapshots.push({
      file: `meta/${file}`,
      number: Number(match[1]),
      id: json.id,
      prevId: json.prevId,
    });
  }
  const snapshotNumbers = new Set(snapshots.map((snapshot) => snapshot.number));
  for (const number of numbers) {
    if (!snapshotNumbers.has(number)) {
      problems.push(`meta/${String(number).padStart(4, "0")}_snapshot.json is missing.`);
    }
  }
  for (const snapshot of snapshots) {
    if (!numbers.includes(snapshot.number)) {
      problems.push(`${snapshot.file} has no matching SQL file.`);
    }
    if (typeof snapshot.id !== "string" || typeof snapshot.prevId !== "string") {
      problems.push(`${snapshot.file} has no string id and prevId.`);
    }
  }
  for (const id of duplicates(snapshots.map((snapshot) => snapshot.id))) {
    const files = snapshots
      .filter((snapshot) => snapshot.id === id)
      .map((snapshot) => snapshot.file);
    problems.push(`Snapshots share the id ${String(id)}: ${files.join(", ")}.`);
  }
  for (const prevId of duplicates(snapshots.map((snapshot) => snapshot.prevId))) {
    const files = snapshots
      .filter((snapshot) => snapshot.prevId === prevId)
      .map((snapshot) => snapshot.file);
    problems.push(
      `Snapshots fork from the same parent ${String(prevId)}: ${files.join(", ")}. Two migrations were generated from the same schema; regenerate the later one.`,
    );
  }
  snapshots.forEach((snapshot, index) => {
    const expected = index === 0 ? ROOT_SNAPSHOT_ID : snapshots[index - 1]!.id;
    if (snapshot.prevId !== expected) {
      problems.push(
        `${snapshot.file} has prevId ${String(snapshot.prevId)}, but the snapshot before it has id ${String(expected)}; the chain is broken.`,
      );
    }
  });

  // Journal: one entry per SQL file, in order, with matching idx and tag.
  const journal = readJson(join(metaDir, "_journal.json"), problems) as
    | { entries?: JournalEntry[] }
    | undefined;
  if (!journal) return problems;
  if (!Array.isArray(journal.entries)) {
    problems.push("meta/_journal.json has no entries array.");
    return problems;
  }
  const entries = journal.entries;
  if (entries.length !== sql.length) {
    problems.push(
      `meta/_journal.json has ${entries.length} entries but there are ${sql.length} SQL files.`,
    );
  }
  for (let index = 0; index < Math.max(entries.length, sql.length); index++) {
    const entry = entries[index];
    const file = sql[index];
    if (!entry) {
      problems.push(`${file!.file} has no journal entry.`);
      continue;
    }
    if (entry.idx !== index) {
      problems.push(`Journal entry ${index} (${String(entry.tag)}) has idx ${String(entry.idx)}.`);
    }
    if (!file) {
      problems.push(`Journal entry ${index} (${String(entry.tag)}) has no SQL file.`);
      continue;
    }
    if (entry.tag !== file.tag) {
      problems.push(
        `Journal entry ${index} has tag ${String(entry.tag)}, but SQL file ${index} is ${file.file}.`,
      );
    }
    // drizzle's migrator skips any migration whose `when` is not later than the
    // newest one a database has applied, so out-of-order times lose migrations.
    const previous = entries[index - 1];
    if (
      previous &&
      typeof previous.when === "number" &&
      (typeof entry.when !== "number" || entry.when <= previous.when)
    ) {
      problems.push(
        `Journal entry ${index} (${String(entry.tag)}) has a "when" no later than the entry before it; databases that applied the earlier one would skip it.`,
      );
    }
  }

  return problems;
}

/** What `drizzle-kit generate` prints when the snapshots match the schema. */
const NO_CHANGES = "No schema changes, nothing to migrate";

const packageDir = resolve(import.meta.dirname, "..");
const drizzleKit = join(packageDir, "node_modules", "drizzle-kit", "bin.cjs");

function runDrizzleKit(args: string[]) {
  // drizzle-kit resolves --out against the working directory and mishandles
  // absolute paths, so pass paths relative to the package.
  return spawnSync(process.execPath, [drizzleKit, ...args], {
    cwd: packageDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 120_000,
  });
}

/** Runs `drizzle-kit check`, which also reports snapshots that fork. */
export function checkWithDrizzleKit(dir: string): string[] {
  const result = runDrizzleKit([
    "check",
    "--dialect",
    "postgresql",
    "--out",
    relative(packageDir, dir) || ".",
  ]);
  if (result.status === 0) return [];
  return [`drizzle-kit check failed:\n${(result.stdout + result.stderr).trim()}`];
}

/**
 * Generates migrations from the schema into a scratch copy of the folder. Any
 * new file means schema.ts changed without a migration.
 */
export function checkSchemaDrift(dir: string, schema: string): string[] {
  const scratch = mkdtempSync(join(tmpdir(), "libby-migrations-"));
  const copy = join(scratch, "drizzle");
  try {
    cpSync(dir, copy, { recursive: true });
    const before = new Set(listFiles(copy));
    const result = runDrizzleKit([
      "generate",
      "--dialect",
      "postgresql",
      "--schema",
      relative(packageDir, schema),
      "--out",
      relative(packageDir, copy),
    ]);
    const output = (result.stdout + result.stderr).trim();
    const added = listFiles(copy).filter((file) => !before.has(file));
    if (added.length > 0) {
      return [
        `schema.ts has changes with no migration (drizzle-kit generate would write ${added.join(", ")}). Run pnpm --filter @rainbot/db db:generate and commit the result.`,
      ];
    }
    // drizzle-kit exits 0 even when it crashes, e.g. on a rename prompt it
    // cannot ask without a terminal, so only its own all-clear counts.
    if (result.status === 0 && output.includes(NO_CHANGES)) return [];
    return [
      `drizzle-kit generate did not confirm the snapshots match schema.ts (a rename prompt means a column or table changed without a migration). Run pnpm --filter @rainbot/db db:generate.\n${output.split("\n").slice(-15).join("\n")}`,
    ];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
}

export function checkMigrations(dir: string, schema: string): string[] {
  const structural = checkMigrationFiles(dir);
  const kit = checkWithDrizzleKit(dir);
  // Drift is only meaningful once the folder itself is sound.
  if (structural.length > 0 || kit.length > 0) return [...structural, ...kit];
  return checkSchemaDrift(dir, schema);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      dir: { type: "string", default: join(packageDir, "drizzle") },
      schema: { type: "string", default: join(packageDir, "src", "schema.ts") },
    },
  });
  const dir = resolve(values.dir);
  const schema = resolve(values.schema);
  if (!existsSync(join(dir, "meta", "_journal.json"))) {
    console.error(`No drizzle migrations folder at ${dir}`);
    process.exit(1);
  }
  const problems = checkMigrations(dir, schema);
  if (problems.length > 0) {
    console.error(`Migration check failed:\n\n${problems.map((p) => `- ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log(
    `Migrations in ${relative(process.cwd(), dir) || "."} are consistent with the schema.`,
  );
}
