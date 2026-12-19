import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionArtifactWrite } from "./artifacts.ts";

// No Postgres runs in tests, so the queries below run against a small
// in-memory fake that understands the statement shapes drizzle generates for
// these functions: single-table selects, inserts and updates whose WHERE is a
// conjunction of equalities and NOT INs, and an EXISTS subquery column.
type Row = Record<string, unknown>;
type Tables = Record<"sessions" | "processing_runs" | "session_artifacts", Row[]>;

const fake = vi.hoisted(() => ({ db: null as unknown, sent: [] as unknown[] }));

vi.mock("./client.ts", () => ({
  get db() {
    return fake.db;
  },
}));
vi.mock("./jobs.ts", () => ({
  JOB_QUEUES: { advanceProcessingRun: "advance-processing-run" },
  startJobQueue: async () => ({
    send: async (...args: unknown[]) => {
      fake.sent.push(args);
      return null;
    },
  }),
  enqueueJob: async (...args: unknown[]) => {
    fake.sent.push(args.slice(1));
  },
  enqueueJobs: async () => {},
}));

const {
  failProcessingRun,
  startInferenceRegeneration,
  storeAggregatedTranscript,
  waitProcessingRun,
} = await import("./processing-runs.ts");

let tables: Tables;

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (depth === 0 && text.startsWith(separator, i)) {
      parts.push(text.slice(start, i).trim());
      start = i + separator.length;
      i += separator.length - 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

function unwrap(text: string): string {
  let result = text.trim();
  while (result.startsWith("(") && result.endsWith(")")) {
    const inner = result.slice(1, -1);
    let depth = 0;
    let balanced = true;
    for (const char of inner) {
      if (char === "(") depth++;
      if (char === ")") depth--;
      if (depth < 0) balanced = false;
    }
    if (!balanced) break;
    result = inner.trim();
  }
  return result;
}

function column(reference: string): string {
  const names = [...reference.matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
  return names.at(-1)!;
}

function value(token: string, params: unknown[], outer?: Row): unknown {
  const trimmed = token.trim();
  if (trimmed.startsWith("$")) return params[Number(trimmed.slice(1)) - 1];
  if (outer) return outer[column(trimmed)];
  throw new Error(`Unsupported value ${token}`);
}

function predicate(where: string, params: unknown[], outer?: Row): (row: Row) => boolean {
  const conditions = splitTopLevel(unwrap(where), " and ").map((condition) => {
    const notIn = /^(.+) not in \((.+)\)$/.exec(condition);
    if (notIn) {
      const values = notIn[2]!.split(",").map((token) => value(token, params));
      return (row: Row) => !values.includes(row[column(notIn[1]!)]);
    }
    const [left, right] = condition.split(" = ");
    const expected = value(right!, params, outer);
    return (row: Row) => row[column(left!)] === expected;
  });
  return (row) => conditions.every((condition) => condition(row));
}

function select(statement: string, params: unknown[], outer?: Row): unknown[][] {
  const [selected, rest] = splitTopLevel(statement.replace(/^select /, ""), " from ");
  const match = /^"(\w+)" where (.+?)(?: limit \$\d+)?(?: for update)?$/s.exec(rest ?? "");
  if (!match) throw new Error(`Unsupported select: ${statement}`);
  const rows = tables[match[1] as keyof Tables].filter(predicate(match[2]!, params, outer));
  const columns = splitTopLevel(selected!, ", ");
  return rows.map((row) =>
    columns.map((expression) => {
      const exists = /^exists \(\((.+)\)\)$/s.exec(expression);
      if (exists) return select(exists[1]!, params, row).length > 0;
      return row[column(expression)];
    }),
  );
}

function insert(statement: string, params: unknown[]): void {
  const match =
    /^insert into "(\w+)" \((.+?)\) values \((.+?)\)(?: on conflict \((.+?)\) do update set (.+))?$/s.exec(
      statement,
    );
  if (!match) throw new Error(`Unsupported insert: ${statement}`);
  const table = tables[match[1] as keyof Tables];
  const columns = match[2]!.split(", ").map(column);
  const row: Row = {};
  match[3]!.split(", ").forEach((token, index) => {
    if (token !== "default") row[columns[index]!] = value(token, params);
  });
  row.id ??= randomUUID();
  if (table === tables.session_artifacts) row.is_current ??= false;
  if (match[4]) {
    const keys = match[4].split(",").map(column);
    const existing = table.find((candidate) => keys.every((key) => candidate[key] === row[key]));
    if (existing) {
      for (const assignment of match[5]!.split(", ")) {
        const [left, right] = assignment.split(" = ");
        existing[column(left!)] = value(right!, params);
      }
      return;
    }
  }
  table.push(row);
}

function update(statement: string, params: unknown[]): unknown[][] {
  const match = /^update "(\w+)" set (.+?) where (.+?)(?: returning (.+))?$/s.exec(statement);
  if (!match) throw new Error(`Unsupported update: ${statement}`);
  const rows = tables[match[1] as keyof Tables].filter(predicate(match[3]!, params));
  for (const row of rows) {
    for (const assignment of match[2]!.split(", ")) {
      const [left, right] = assignment.split(" = ");
      row[column(left!)] = value(right!, params);
    }
  }
  const returning = match[4]?.split(", ").map(column) ?? [];
  return rows.map((row) => returning.map((name) => row[name]));
}

function fakeDatabase() {
  const proxy = drizzle(async (statement, params) => {
    if (statement.startsWith("select")) return { rows: select(statement, params) };
    if (statement.startsWith("insert")) {
      insert(statement, params);
      return { rows: [] };
    }
    if (statement.startsWith("update")) return { rows: update(statement, params) };
    throw new Error(`Unsupported statement: ${statement}`);
  });
  return Object.assign(Object.create(proxy) as object, {
    transaction: (callback: (tx: typeof proxy) => unknown) => callback(proxy),
  });
}

const artifact: SessionArtifactWrite = {
  bucket: "artifacts",
  objectKey: "campaign/session/run/transcript.json",
  contentType: "application/json",
  formatVersion: 1,
  byteSize: 42,
  sha256: "a".repeat(64),
};

function aggregatingRun(runId: string, kind: string) {
  tables.sessions[0]!.active_run_id = runId;
  tables.sessions[0]!.status = "transcribing";
  tables.processing_runs.push({ id: runId, session_id: "session-1", kind, status: "aggregating" });
}

beforeEach(() => {
  tables = {
    sessions: [{ id: "session-1", status: "transcribing", active_run_id: null }],
    processing_runs: [],
    session_artifacts: [],
  };
  fake.sent = [];
  fake.db = fakeDatabase();
});

describe("storeAggregatedTranscript", () => {
  it("lets a session whose first run failed regenerate its recap from that transcript", async () => {
    aggregatingRun("run-1", "recording");

    expect(await storeAggregatedTranscript("run-1", artifact)).toBe(true);
    // The language model is down for longer than the retries last.
    await failProcessingRun("run-1", "Processing exhausted its retry limit: 503");
    expect(tables.sessions[0]).toMatchObject({ status: "failed", active_run_id: null });

    const regenerationId = await startInferenceRegeneration("session-1");
    const transcript = tables.session_artifacts[0]!;
    expect(tables.processing_runs.find((run) => run.id === regenerationId)).toMatchObject({
      kind: "inference",
      status: "summarizing",
      source_transcript_artifact_id: transcript.id,
    });
    expect(tables.sessions[0]).toMatchObject({
      status: "summarizing",
      active_run_id: regenerationId,
    });
  });

  it("publishes a session's first transcript when it is aggregated", async () => {
    aggregatingRun("run-1", "recording");

    await storeAggregatedTranscript("run-1", artifact);

    expect(tables.session_artifacts).toEqual([
      expect.objectContaining({
        generated_by_run_id: "run-1",
        kind: "transcript",
        is_current: true,
      }),
    ]);
    expect(tables.processing_runs[0]!.status).toBe("summarizing");
  });

  it("keeps a published transcript until a re-transcription completes", async () => {
    tables.session_artifacts.push({
      id: "old",
      session_id: "session-1",
      generated_by_run_id: "run-0",
      kind: "transcript",
      is_current: true,
    });
    aggregatingRun("run-2", "transcript");

    await storeAggregatedTranscript("run-2", artifact);
    await failProcessingRun("run-2", "boom");

    expect(tables.session_artifacts.map(({ id, is_current }) => ({ id, is_current }))).toEqual([
      { id: "old", is_current: true },
      { id: expect.any(String), is_current: false },
    ]);
    await startInferenceRegeneration("session-1");
    expect(tables.processing_runs.at(-1)!.source_transcript_artifact_id).toBe("old");
  });

  it("changes nothing for a run that has moved past aggregation", async () => {
    aggregatingRun("run-1", "recording");
    tables.processing_runs[0]!.status = "summarizing";

    expect(await storeAggregatedTranscript("run-1", artifact)).toBe(false);
    expect(tables.session_artifacts).toEqual([]);
  });
});

describe("waitProcessingRun", () => {
  it("keeps the run at its stage and checks it again later", async () => {
    aggregatingRun("run-1", "recording");
    tables.processing_runs[0]!.status = "summarizing";

    await waitProcessingRun("run-1", "job-1", "No model is set for Recaps and world.", 60);
    await waitProcessingRun("run-1", "job-1", "No model is set for Recaps and world.", 60);

    expect(tables.processing_runs[0]).toMatchObject({
      status: "summarizing",
      error: "No model is set for Recaps and world.",
    });
    const [first, second] = fake.sent as [string, object, { id: string; startAfter: number }][];
    expect(first![0]).toBe("advance-processing-run");
    expect(first![1]).toEqual({ runId: "run-1" });
    expect(first![2].startAfter).toBe(60);
    // A redelivered job queues the same follow-up, which pg-boss drops.
    expect(second![2].id).toBe(first![2].id);
  });

  it("stops waiting once the run has finished", async () => {
    aggregatingRun("run-1", "recording");
    tables.processing_runs[0]!.status = "failed";

    await waitProcessingRun("run-1", "job-1", "No model is set for Recaps and world.", 60);

    expect(fake.sent).toEqual([]);
    expect(tables.processing_runs[0]!.error).toBeUndefined();
  });
});
