import { inArray, sql, type SQL } from "drizzle-orm";
import { db } from "./client.ts";
import { RUN_JOB_QUEUES, SPEAKER_DETECTION_QUEUES, liveRunJobSql } from "./jobs.ts";
import { processingRuns, sessionSegments, sessions } from "./schema.ts";

// The one rule for when a session's active run has stopped, shared by the
// admin failures page (session-problems.ts) and the pages players and DMs
// see (queries.ts), so the two never disagree about a run.
//
// A run that is transcribing or writing the recap but has not moved for this
// long has stopped: nothing it does takes more than a few minutes between
// writes (each clip transcribed, each step of the recap).
//
// Speaker detection is the exception: it writes nothing while it works, and
// one attempt may wait on the diarization server for hours (up to
// AI_DIARIZATION_TIMEOUT_SECONDS, 4 hours by default and 8 at most). So a
// detecting run counts as stuck only after the same quiet spell with no live
// speaker-detection job in pg-boss (liveRunJobSql): its worker died, or its
// job finished or gave up without moving the run on.
//
// A run held for the AI settings, an outage or a busy provider is the other
// exception: it carries on by itself, from a delayed job that wakes it (every
// few minutes, or after a Retry-After of at most an hour). So it is stuck only
// after the same quiet spell with no live job for it: its job was lost, and
// nothing will wake it. Its wait (waiting_for, waiting_since) is left as it
// is, so the worker's give-up clock (heldTooLong) keeps counting.
export const STUCK_PROCESSING_MS = 2 * 60 * 60 * 1000;

// When the run in scope as processing_runs last made progress: its own last
// write, or its newest clip's.
export function runActivitySql(): SQL {
  const r = processingRuns;
  const seg = sessionSegments;
  return sql`greatest(${r.updatedAt}, (
          select max(${seg.updatedAt}) from ${seg} where ${seg.transcriptionRunId} = ${r.id}
        ))`;
}

// Whether the session in scope as sessions, whose active run is in scope as
// processing_runs, is past recording and its run has not moved since
// `activityAt` (runActivitySql) for STUCK_PROCESSING_MS. Such a run is stuck
// unless runJobAliveSql says a job is left to finish or wake it. Reads no job
// table, so a page can ask it of every session it lists.
//
// A regeneration of a finished session leaves it done while its run works
// (laterRunSessionStatus), so done counts too.
export function quietActiveRunSql(activityAt: SQL): SQL {
  const s = sessions;
  const r = processingRuns;
  return sql`${s.status} in ('detecting', 'transcribing', 'summarizing', 'done')
        and ${r.status} not in ('recording', 'done', 'failed')
        and ${activityAt} < now() - make_interval(secs => ${STUCK_PROCESSING_MS / 1000})`;
}

// Whether a quiet run (quietActiveRunSql) in scope as processing_runs still
// has a job to finish or wake it, so it is not stuck. Reads pg-boss's job
// table once per query (liveRunJobSql).
export function runJobAliveSql(): SQL {
  const r = processingRuns;
  return sql`(case
          -- Speaker detection is quiet while it works: it is stuck only when
          -- no job is left alive to finish it, held or not.
          when ${r.status} = 'detecting'
            then ${liveRunJobSql(r.id, SPEAKER_DETECTION_QUEUES)}
          -- A run held for the AI settings, an AI service outage or a busy
          -- provider is on hold, not stuck, while a job is left to wake it.
          when ${r.waitingFor} is not null then ${liveRunJobSql(r.id, RUN_JOB_QUEUES)}
          else false
        end)`;
}

// Whether the session in scope as sessions has an active run that is held
// (waiting_for) and quiet (quietActiveRunSql): held past the time its job
// would have woken it, so heldRunsWithoutLiveJob should look at its job.
// Reads no job table, and looks at the run's clips only for a held run.
export function quietHeldActiveRunSql(): SQL<boolean> {
  const r = processingRuns;
  return sql<boolean>`coalesce((
      select case when ${r.waitingFor} is null then false
        else ${quietActiveRunSql(runActivitySql())} end
      from ${r} where ${r.id} = ${sessions.activeRunId}
    ), false)`;
}

// Of these held, quiet runs (quietHeldActiveRunSql), the ones with no live
// job left to wake them: stuck, by the same rule as the failures page. One
// read of the job table, with JIT off like the failures page's queries.
export async function heldRunsWithoutLiveJob(runIds: readonly string[]): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const r = processingRuns;
  const rows = await readWithoutJit<{ id: string }>(sql`
    select ${r.id} as id from ${r}
    where ${inArray(r.id, [...runIds])} and ${r.waitingFor} is not null
      and not ${runJobAliveSql()}
  `);
  return new Set(rows.map((row) => row.id));
}

// Remembers what heldRunsWithoutLiveJob said about each held, quiet run for
// `maxAgeMs`, so the pages that show a hold read the job table at most once
// a minute per such run, however many people load them or how often the
// status stream polls (every second). Every reader in the process shares one
// (lostHolds). The answer may lag the job table by that much either way: a
// run is only asked about once it has been held and quiet for
// STUCK_PROCESSING_MS, so a minute more changes little, and an admin's
// restart reaches players within it.
export class LostHoldMemo {
  private readonly checked = new Map<string, { lost: boolean; at: number }>();
  private readonly maxAgeMs: number;

  constructor(maxAgeMs = 60_000) {
    this.maxAgeMs = maxAgeMs;
  }

  async lost(runIds: readonly string[], now = Date.now()): Promise<Set<string>> {
    // Forget what has expired, so runs no longer asked about don't pile up.
    for (const [id, seen] of this.checked) {
      if (now - seen.at >= this.maxAgeMs) this.checked.delete(id);
    }
    const unknown = runIds.filter((id) => !this.checked.has(id));
    if (unknown.length > 0) {
      const found = await heldRunsWithoutLiveJob(unknown);
      for (const id of unknown) this.checked.set(id, { lost: found.has(id), at: now });
    }
    return new Set(runIds.filter((id) => this.checked.get(id)?.lost));
  }

  clear(): void {
    this.checked.clear();
  }
}

// The memo every reader in the process shares. Tests clear it (db-setup.ts)
// so each starts fresh, and clear it again when they change a job's state.
export const lostHolds = new LostHoldMemo();

// The hold players and DMs are told about: none once its run's job was lost
// (heldRunsWithoutLiveJob, through lostHolds), since nothing will pick the
// session back up until it is restarted, so it reads like any other stuck
// run. `heldQuiet` is quietHeldActiveRunSql, read with the session; only
// sessions where it is true can cost a look at the job table, all of them in
// one query.
export async function withoutLostHolds<
  T extends { waitingFor: unknown; activeRunId: string | null; heldQuiet: boolean },
>(rows: T[]): Promise<Omit<T, "activeRunId" | "heldQuiet">[]> {
  const quiet = rows.flatMap((row) => (row.heldQuiet && row.activeRunId ? [row.activeRunId] : []));
  const lost = quiet.length === 0 ? new Set<string>() : await lostHolds.lost(quiet);
  return rows.map(({ activeRunId, heldQuiet: _heldQuiet, ...row }) =>
    activeRunId && lost.has(activeRunId) ? { ...row, waitingFor: null } : row,
  );
}

// Runs a query with JIT compilation off. The failures page's queries join
// many tables and correlated subqueries, so on a large install their planned
// cost passes Postgres's JIT thresholds, and compiling them took seconds
// against milliseconds of execution; a read of pg-boss's job table alone can
// pass them too. SET LOCAL needs a transaction and lasts only until it ends,
// so no other query on the connection is affected. The transaction costs its
// BEGIN and COMMIT round trips; the SET and the query are sent together
// (pipelined), so it costs no third.
export async function readWithoutJit<T extends Record<string, unknown>>(query: SQL): Promise<T[]> {
  return db.transaction(async (tx) => {
    const [, rows] = await Promise.all([
      tx.execute(sql`set local jit = off`),
      tx.execute<T>(query),
    ]);
    return [...rows] as T[];
  });
}
