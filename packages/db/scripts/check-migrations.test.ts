import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  checkMigrationFiles,
  checkMigrations,
  checkSchemaDrift,
  checkWithDrizzleKit,
} from "./check-migrations.ts";

const packageDir = resolve(import.meta.dirname, "..");
const schema = join(packageDir, "src", "schema.ts");

// Each test breaks its own copy of the real migrations folder.
let scratch: string;
let dir: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "libby-migrations-test-"));
  dir = join(scratch, "drizzle");
  cpSync(join(packageDir, "drizzle"), dir, { recursive: true });
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

type Journal = { entries: { idx: number; tag: string; when: number }[] };

function readJournal(): Journal {
  return JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as Journal;
}

function writeJournal(journal: Journal) {
  writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify(journal, null, 2));
}

function snapshotPath(number: number) {
  return join(dir, "meta", `${String(number).padStart(4, "0")}_snapshot.json`);
}

function editSnapshot(number: number, edit: (snapshot: Record<string, any>) => void) {
  const snapshot = JSON.parse(readFileSync(snapshotPath(number), "utf8"));
  edit(snapshot);
  writeFileSync(snapshotPath(number), JSON.stringify(snapshot, null, 2));
}

/** The number of the newest migration. */
function latest() {
  return readJournal().entries.length - 1;
}

/** Adds migration `number` + 1 as a parallel PR would, generated from `parent`. */
function addMigration(name: string, parent: number) {
  const number = latest() + 1;
  const tag = `${String(number).padStart(4, "0")}_${name}`;
  writeFileSync(join(dir, `${tag}.sql`), "SELECT 1;\n");
  const parentSnapshot = JSON.parse(readFileSync(snapshotPath(parent), "utf8"));
  writeFileSync(
    snapshotPath(number),
    JSON.stringify({ ...parentSnapshot, id: crypto.randomUUID(), prevId: parentSnapshot.id }),
  );
  const journal = readJournal();
  const last = journal.entries.at(-1)!;
  journal.entries.push({ ...last, idx: number, tag, when: last.when + 1000 });
  writeJournal(journal);
  return tag;
}

describe("checkMigrationFiles", () => {
  test("passes the committed migrations", () => {
    expect(checkMigrationFiles(join(packageDir, "drizzle"))).toEqual([]);
  });

  test("passes a migration appended on top of the newest one", () => {
    addMigration("next", latest());
    expect(checkMigrationFiles(dir)).toEqual([]);
  });

  test("fails two SQL files that share a number", () => {
    const n = String(latest()).padStart(4, "0");
    writeFileSync(join(dir, `${n}_parallel_pr.sql`), "SELECT 1;\n");
    expect(checkMigrationFiles(dir)).toContainEqual(
      expect.stringMatching(new RegExp(`^Migration number ${n} is used by more than one SQL file`)),
    );
  });

  test("fails two snapshots generated from the same parent", () => {
    const n = latest();
    addMigration("parallel_pr", n - 1);
    const problems = checkMigrationFiles(dir);
    expect(problems).toContainEqual(expect.stringMatching(/^Snapshots fork from the same parent/));
    expect(problems).toContainEqual(expect.stringMatching(/the chain is broken/));
  });

  test("fails a snapshot whose prevId names no snapshot", () => {
    editSnapshot(latest(), (snapshot) => {
      snapshot.prevId = crypto.randomUUID();
    });
    expect(checkMigrationFiles(dir)).toEqual([expect.stringMatching(/the chain is broken/)]);
  });

  test("fails a missing snapshot and a snapshot with no SQL file", () => {
    const n = latest();
    renameSync(snapshotPath(n), snapshotPath(n + 1));
    const problems = checkMigrationFiles(dir);
    expect(problems).toContainEqual(expect.stringMatching(/_snapshot\.json is missing/));
    expect(problems).toContainEqual(expect.stringMatching(/has no matching SQL file/));
  });

  test("fails a gap in the numbering", () => {
    const tag = readJournal().entries.at(-1)!.tag;
    const n = latest();
    const skipped = tag.replace(/^\d{4}/, String(n + 1).padStart(4, "0"));
    renameSync(join(dir, `${tag}.sql`), join(dir, `${skipped}.sql`));
    expect(checkMigrationFiles(dir)).toContainEqual(
      expect.stringMatching(/^Migration numbers skip/),
    );
  });

  test("fails a SQL file with no journal entry", () => {
    const tag = addMigration("unjournaled", latest());
    const journal = readJournal();
    journal.entries.pop();
    writeJournal(journal);
    expect(checkMigrationFiles(dir)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/has \d+ entries but there are \d+ SQL files/),
        `${tag}.sql has no journal entry.`,
      ]),
    );
  });

  test("fails a journal entry with a different tag", () => {
    const journal = readJournal();
    journal.entries.at(-1)!.tag = "9999_renamed";
    writeJournal(journal);
    expect(checkMigrationFiles(dir)).toEqual([
      expect.stringMatching(/has tag 9999_renamed, but SQL file/),
    ]);
  });

  test("fails journal entries out of order", () => {
    const journal = readJournal();
    const [a, b] = journal.entries.slice(-2);
    journal.entries.splice(-2, 2, { ...b!, idx: a!.idx }, { ...a!, idx: b!.idx });
    writeJournal(journal);
    expect(checkMigrationFiles(dir)).toContainEqual(
      expect.stringMatching(/has tag .* but SQL file/),
    );
  });

  test("fails a wrong idx", () => {
    const journal = readJournal();
    journal.entries.at(-1)!.idx += 1;
    writeJournal(journal);
    expect(checkMigrationFiles(dir)).toEqual([expect.stringMatching(/has idx \d+\.$/)]);
  });

  test("fails a journal entry older than the one before it", () => {
    const journal = readJournal();
    journal.entries.at(-1)!.when = journal.entries.at(-2)!.when - 1;
    writeJournal(journal);
    expect(checkMigrationFiles(dir)).toEqual([expect.stringMatching(/would skip it\.$/)]);
  });
});

describe("drizzle-kit", () => {
  test("check passes the committed migrations and fails a fork", () => {
    expect(checkWithDrizzleKit(dir)).toEqual([]);
    addMigration("parallel_pr", latest() - 1);
    expect(checkWithDrizzleKit(dir)).toEqual([expect.stringMatching(/collision/)]);
  });

  test("generate finds no drift in the committed migrations", () => {
    expect(checkSchemaDrift(dir, schema)).toEqual([]);
  });

  // Dropping a column from the newest snapshot is the same as adding it to
  // schema.ts without generating a migration.
  test("fails schema.ts changed without a migration", () => {
    editSnapshot(latest(), (snapshot) => {
      delete snapshot.tables["public.users"].columns.subscription_status;
    });
    expect(checkSchemaDrift(dir, schema)).toEqual([
      expect.stringMatching(/^schema\.ts has changes with no migration/),
    ]);
  });

  test("fails a rename drizzle-kit would have to ask about", () => {
    editSnapshot(latest(), (snapshot) => {
      const columns = snapshot.tables["public.users"].columns;
      columns.sub_status = { ...columns.subscription_status, name: "sub_status" };
      delete columns.subscription_status;
    });
    expect(checkSchemaDrift(dir, schema)).toEqual([
      expect.stringMatching(/^drizzle-kit generate did not confirm/),
    ]);
  });

  test("checkMigrations skips drift when the folder itself is broken", () => {
    addMigration("parallel_pr", latest() - 1);
    const problems = checkMigrations(dir, schema);
    expect(problems.length).toBeGreaterThan(0);
    expect(problems.join("\n")).not.toMatch(/schema\.ts/);
  });
});
