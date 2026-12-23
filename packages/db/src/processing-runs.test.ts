import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionArtifactWrite } from "./artifacts.ts";

// No Postgres runs in tests, so the queries below run against a small
// in-memory fake that understands the statement shapes drizzle generates for
// these functions: single-table selects, inserts and updates whose WHERE is a
// conjunction of equalities and NOT INs, an EXISTS subquery column, and an
// update that sets a column from CASE WHEN EXISTS or CASE WHEN … ELSE.
type Row = Record<string, unknown>;
type Tables = Record<
  "sessions" | "processing_runs" | "session_artifacts" | "session_segments" | "world_updates",
  Row[]
>;

const fake = vi.hoisted(() => ({ db: null as unknown, sent: [] as unknown[] }));

vi.mock("./client.ts", () => ({
  get db() {
    return fake.db;
  },
  TimeLimitedDb: vi.fn(),
}));
vi.mock("./jobs.ts", () => ({
  JOB_QUEUES: {
    advanceProcessingRun: "advance-processing-run",
    transcribeSegment: "transcribe-segment",
  },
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
// The fake database below reads plain columns only, and has no voices.
vi.mock("./transcription.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./transcription.ts")>()),
  everyoneLeftOut: async () => false,
}));
vi.mock("./silent-transcript.ts", async () => {
  const { sql } = await import("drizzle-orm");
  const noLines = () => sql`"no_lines"`;
  return {
    nothingToRecapSql: noLines,
    transcriptSilentSql: noLines,
    transcriptHasLinesSql: noLines,
    withoutLinesSql: noLines,
    keptResultsSql: noLines,
  };
});

const {
  exhaustProcessingRun,
  failProcessingRun,
  recordProcessingRunError,
  startInferenceRegeneration,
  storeAggregatedTranscript,
  waitProcessingRun,
} = await import("./processing-runs.ts");
const { clearProcessingRunWait } = await import("./run-waiting.ts");
const { waitSegmentTranscription } = await import("./transcription.ts");
const { recapLinkJobId, waitingSegmentJobId } = await import("./processing-state.ts");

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
  const literal = /^'(.*)'$/.exec(trimmed);
  if (literal) return literal[1];
  if (outer) return outer[column(trimmed)];
  throw new Error(`Unsupported value ${token}`);
}

function predicate(where: string, params: unknown[], outer?: Row): (row: Row) => boolean {
  const conditions = splitTopLevel(unwrap(where), " and ").map((condition) => {
    const notNull = /^(.+) is not null$/.exec(condition);
    if (notNull) return (row: Row) => row[column(notNull[1]!)] != null;
    const notIn = /^(.+) not in \((.+)\)$/.exec(condition);
    if (notIn) {
      const values = notIn[2]!.split(",").map((token) => value(token, params));
      return (row: Row) => !values.includes(row[column(notIn[1]!)]);
    }
    const isIn = /^(.+) in \((.+)\)$/.exec(condition);
    if (isIn) {
      const values = isIn[2]!.split(",").map((token) => value(token, params));
      return (row: Row) => values.includes(row[column(isIn[1]!)]);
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
  splitTopLevel(match[3]!, ", ").forEach((token, index) => {
    if (token === "default") return;
    // A later run's notification channel is read by a subquery, which the
    // Postgres-backed tests cover; here the run gets none.
    row[columns[index]!] = /^(\(\s*select |case when )/.test(token) ? null : value(token, params);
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

// A timestamp column's value arrives as drizzle's ISO string; the fake keeps
// it as the Date the column reads back as.
function timestamp(param: unknown): unknown {
  return typeof param === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(param)
    ? new Date(param)
    : param;
}

function update(statement: string, params: unknown[]): unknown[][] {
  // The WHERE is found at the top level, past any subquery in the SET.
  const [head, tail] = splitTopLevel(statement, " where ");
  const set = /^update "(\w+)" set (.+)$/s.exec(head ?? "");
  const where = /^(.+?)(?: returning (.+))?$/s.exec(tail ?? "");
  if (!set || !where) throw new Error(`Unsupported update: ${statement}`);
  const rows = tables[set[1] as keyof Tables].filter(predicate(where[1]!, params));
  for (const row of rows) {
    // As in Postgres, a column on the right reads the row as it was.
    const before = { ...row };
    for (const assignment of splitTopLevel(set[2]!, ", ")) {
      const equals = assignment.indexOf(" = ");
      const left = assignment.slice(0, equals);
      const right = assignment.slice(equals + 3);
      const caseExists = /^case when exists \((.+)\) then '(\w+)' else '(\w+)' end$/s.exec(right);
      if (caseExists) {
        const found = select(caseExists[1]!.replace(/\s+/g, " ").trim(), params).length > 0;
        row[column(left)] = found ? caseExists[2] : caseExists[3];
        continue;
      }
      const caseElse = /^case when (\S+) = '(\w+)' then '(\w+)' else (\S+) end$/.exec(right);
      if (caseElse) {
        row[column(left)] =
          row[column(caseElse[1]!)] === caseElse[2] ? caseElse[3] : value(caseElse[4]!, params);
        continue;
      }
      const caseWhen = /^case when (\S+) = '(\w+)' then (\S+) end$/.exec(right);
      if (caseWhen) {
        row[column(left)] =
          before[column(caseWhen[1]!)] === caseWhen[2] ? before[column(caseWhen[3]!)] : null;
        continue;
      }
      // waiting_since: kept while the reason is the same, else restarted.
      const sameReason =
        /^case when (\S+) is not distinct from (\$\d+) then coalesce\((\S+), (\$\d+)\) else (\$\d+) end$/.exec(
          right,
        );
      if (sameReason) {
        const now = timestamp(value(sameReason[5]!, params, before));
        row[column(left)] =
          before[column(sameReason[1]!)] === value(sameReason[2]!, params, before)
            ? (before[column(sameReason[3]!)] ?? now)
            : now;
        continue;
      }
      const coalesce = /^coalesce\((.+), (now\(\)|\$\d+)\)$/.exec(right);
      row[column(left)] = coalesce
        ? (before[column(coalesce[1]!)] ??
          (coalesce[2] === "now()" ? new Date() : timestamp(value(coalesce[2]!, params, before))))
        : right === "null"
          ? null
          : value(right, params, before);
    }
  }
  const returning = where[2]?.split(", ").map(column) ?? [];
  return rows.map((row) => returning.map((name) => row[name]));
}

// markProcessingRunWaiting's update, which reads the run's reason as it was
// from a subquery that locks the row (the Postgres-backed tests cover the
// locking): `update … from (select … where id = $n for update) held_before
// where id = held_before.id and … returning held_before.waiting_for is null
// as began`. The SET reads held_before's columns, which are the row as it
// was, as update() reads any column on the right.
function updateHeldBefore(statement: string, params: unknown[]): Row[] {
  const match =
    /^(update "(\w+)" set .+?) from \( select .+? where "\w+"\."id" = (\$\d+) for update \) held_before where "\w+"\."id" = held_before\.id and (.+?) returning held_before\.(\w+) is null as began$/.exec(
      statement.replace(/\s+/g, " ").trim(),
    );
  if (!match) throw new Error(`Unsupported update: ${statement}`);
  const [, head, table, idParam, where, reasonColumn] = match;
  const row = tables[table as keyof Tables].find(
    (candidate) => candidate.id === value(idParam!, params) && predicate(where!, params)(candidate),
  );
  if (!row) return [];
  const began = row[reasonColumn!] == null;
  const set = head!.replace(/held_before\.(\w+)/g, `"${table}"."$1"`);
  update(`${set} where "${table}"."id" = ${idParam}`, params);
  return [{ began }];
}

function fakeDatabase() {
  const proxy = drizzle(async (statement, params) => {
    // drizzle turns postgres.js's own date serializers off and maps column
    // values to strings itself, so the real client cannot bind a Date that
    // reaches it some other way, such as inside a raw sql template.
    if (params.some((param) => param instanceof Date)) {
      throw new Error(`postgres.js cannot bind a Date parameter: ${statement}`);
    }
    if (statement.startsWith("select")) return { rows: select(statement, params) };
    if (statement.startsWith("insert")) {
      insert(statement, params);
      return { rows: [] };
    }
    if (statement.trimStart().startsWith("update") && statement.includes(" held_before")) {
      return { rows: updateHeldBefore(statement, params) };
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
    world_updates: [],
    sessions: [{ id: "session-1", status: "transcribing", active_run_id: null }],
    processing_runs: [],
    session_artifacts: [],
    session_segments: [],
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
    // The admin failures page shows the step it failed in.
    expect(tables.processing_runs[0]).toMatchObject({
      status: "failed",
      failed_step: "summarizing",
    });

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

    await waitProcessingRun(
      "run-1",
      "job-1",
      "recaps_no_model",
      "No model is set for Recaps and world.",
      60,
    );
    const since = tables.processing_runs[0]!.waiting_since;
    await waitProcessingRun(
      "run-1",
      "job-1",
      "recaps_no_model",
      "No model is set for Recaps and world.",
      60,
    );

    expect(tables.processing_runs[0]).toMatchObject({
      status: "summarizing",
      error: "No model is set for Recaps and world.",
      waiting_for: "recaps_no_model",
    });
    // A later check keeps when the wait began, for the admin list.
    expect(since).toBeInstanceOf(Date);
    expect(tables.processing_runs[0]!.waiting_since).toBe(since);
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

    await waitProcessingRun(
      "run-1",
      "job-1",
      "recaps_no_model",
      "No model is set for Recaps and world.",
      60,
    );

    expect(fake.sent).toEqual([]);
    expect(tables.processing_runs[0]!.error).toBeUndefined();
  });
});

describe("clearing a wait", () => {
  function waitingRun() {
    aggregatingRun("run-1", "recording");
    Object.assign(tables.processing_runs[0]!, {
      status: "transcribing",
      waiting_for: "transcription_no_model",
      waiting_since: new Date(0),
      error: "No model is set for Transcription.",
    });
  }

  it("clears once the run gets past it", async () => {
    waitingRun();
    await clearProcessingRunWait("run-1");
    expect(tables.processing_runs[0]).toMatchObject({
      waiting_for: null,
      waiting_since: null,
      error: null,
    });
  });

  it("stops waiting when the run meets an ordinary outage instead, keeping the hold's time", async () => {
    waitingRun();
    await recordProcessingRunError("run-1", "503 Service Unavailable");
    expect(tables.processing_runs[0]).toMatchObject({
      waiting_for: null,
      waiting_since: new Date(0),
      error: "503 Service Unavailable",
    });
  });

  it("clears when the run fails", async () => {
    waitingRun();
    await failProcessingRun("run-1", "No clip could be transcribed");
    expect(tables.processing_runs[0]).toMatchObject({ status: "failed", waiting_for: null });
  });
});

describe("waitSegmentTranscription", () => {
  function claimedClip() {
    aggregatingRun("run-1", "recording");
    tables.processing_runs[0]!.status = "transcribing";
    tables.session_segments.push({
      session_id: "session-1",
      segment_id: "segment-1",
      transcription_run_id: "run-1",
      transcription_job_id: "job-1",
      transcription_status: "processing",
    });
  }
  const NOT_IMPLEMENTED = "Transcription server returned 501 Not Implemented for model gemma3";

  it("puts the clip back under a delayed job and marks the run waiting", async () => {
    claimedClip();

    expect(
      await waitSegmentTranscription(
        "job-1",
        "run-1",
        "session-1",
        "segment-1",
        "transcription_unsupported",
        NOT_IMPLEMENTED,
        300,
      ),
    ).toBe("began");

    const nextJobId = waitingSegmentJobId("job-1");
    expect(tables.session_segments[0]).toMatchObject({
      transcription_status: "pending",
      transcription_job_id: nextJobId,
      error: NOT_IMPLEMENTED,
    });
    expect(tables.processing_runs[0]).toMatchObject({
      status: "transcribing",
      waiting_for: "transcription_unsupported",
      error: NOT_IMPLEMENTED,
    });
    expect(fake.sent).toEqual([
      [
        "transcribe-segment",
        { jobId: nextJobId, sessionId: "session-1", runId: "run-1", segmentId: "segment-1" },
        nextJobId,
        300,
      ],
    ]);
  });

  it("does nothing for a redelivered job whose clip has moved on", async () => {
    claimedClip();
    const args = [
      "job-1",
      "run-1",
      "session-1",
      "segment-1",
      "transcription_no_model",
      "No model is set for Transcription.",
      60,
    ] as const;
    await waitSegmentTranscription(...args);

    expect(await waitSegmentTranscription(...args)).toBeNull();
    expect(fake.sent).toHaveLength(1);
  });

  it("reports only the first clip of a run as beginning the wait", async () => {
    claimedClip();
    tables.session_segments.push({
      ...tables.session_segments[0]!,
      segment_id: "segment-2",
      transcription_job_id: "job-2",
    });
    const wait = (jobId: string, segmentId: string) =>
      waitSegmentTranscription(
        jobId,
        "run-1",
        "session-1",
        segmentId,
        "transcription_refused",
        "401 Unauthorized",
        300,
      );

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-12-18T20:00:00Z"));
      expect(await wait("job-1", "segment-1")).toBe("began");
      vi.setSystemTime(new Date("2026-12-18T20:00:01Z"));
      expect(await wait("job-2", "segment-2")).toBe("continued");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("exhaustProcessingRun", () => {
  it("marks only the notification failed when the recap link job ran out of retries", async () => {
    aggregatingRun("run-1", "recording");
    Object.assign(tables.processing_runs[0]!, {
      status: "done",
      notification_channel_id: "channel-1",
      notification_status: "pending",
    });

    await exhaustProcessingRun(
      { runId: "run-1", notice: "ready" },
      "Processing exhausted its retry limit",
    );

    expect(tables.processing_runs[0]).toMatchObject({
      status: "done",
      notification_status: "failed",
      error: "Posting the recap link exhausted its retry limit",
    });
    expect(fake.sent).toEqual([]);
  });

  it("still sends the link when another job died after the run finished", async () => {
    aggregatingRun("run-1", "recording");
    Object.assign(tables.processing_runs[0]!, {
      status: "done",
      notification_channel_id: "channel-1",
      notification_status: "pending",
    });

    await exhaustProcessingRun({ runId: "run-1" }, "Processing exhausted its retry limit");

    expect(tables.processing_runs[0]).toMatchObject({
      status: "done",
      notification_status: "pending",
    });
    const [[queue, data, options]] = fake.sent as [string, object, { id: string }][];
    expect(queue).toBe("advance-processing-run");
    expect(data).toEqual({ runId: "run-1", notice: "ready" });
    expect(options.id).toBe(recapLinkJobId("run-1"));
  });

  it("leaves a link that was sent meanwhile alone", async () => {
    aggregatingRun("run-1", "recording");
    Object.assign(tables.processing_runs[0]!, {
      status: "done",
      notification_status: "completed",
    });

    await exhaustProcessingRun({ runId: "run-1" }, "Processing exhausted its retry limit");

    expect(tables.processing_runs[0]).toMatchObject({
      status: "done",
      notification_status: "completed",
    });
    expect(tables.processing_runs[0]!.error).toBeUndefined();
  });

  it("still fails a run that had not finished", async () => {
    aggregatingRun("run-1", "recording");
    Object.assign(tables.processing_runs[0]!, { status: "summarizing", error: "503" });

    await exhaustProcessingRun({ runId: "run-1" }, "Processing exhausted its retry limit");

    expect(tables.processing_runs[0]).toMatchObject({
      status: "failed",
      error: "Processing exhausted its retry limit: 503",
    });
    expect(tables.sessions[0]).toMatchObject({ status: "failed", active_run_id: null });
  });

  it("leaves a session done when a regeneration of it runs out of retries", async () => {
    tables.processing_runs.push({ id: "run-0", session_id: "session-1", status: "done" });
    aggregatingRun("run-1", "inference");
    Object.assign(tables.processing_runs[1]!, { status: "summarizing" });

    await exhaustProcessingRun({ runId: "run-1" }, "Processing exhausted its retry limit");

    expect(tables.processing_runs[1]).toMatchObject({ status: "failed" });
    expect(tables.sessions[0]).toMatchObject({ status: "done", active_run_id: null });
  });
});
