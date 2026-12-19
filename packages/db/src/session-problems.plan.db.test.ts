import { sql, type SQL } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { JOB_QUEUES } from "./jobs.ts";
import {
  countOpenSessionProblems,
  listSessionProblems,
  listStuckWorldUpdates,
  openSessionProblemsCountQuery,
  readWithoutJit,
  sessionProblemsQuery,
  stuckWorldUpdatesListQuery,
} from "./session-problems.ts";

// The admin badge (countOpenSessionProblems) runs on every admin page. pg-boss
// keeps finished jobs for days, so a lookup of the job table once per run or
// per world update grows with both and took the badge to seconds. This test
// seeds an install big enough for Postgres to pick such a plan (with the old
// correlated lookup, it scanned the job table once for each of the 67 held
// runs here; at 20,000 sessions it still hashed it), and checks that every
// scan of the job table runs once per query at most.
//
// The rows are inserted in bulk with SQL rather than through the fixtures:
// tens of thousands of sessions and jobs through the application's functions
// would take minutes, and only the shape of the data matters here.

const SESSIONS = 50_000;
// One session in ACTIVE has a run that is past recording and has not moved
// for three hours. A third of those are finding speakers with a live job; the
// rest are held for the AI settings, half with a delayed job to wake them.
const ACTIVE = 500;
const FINISHED_CLIP_JOBS = 5000;

const runId = (i: SQL) => sql`('10000000-0000-4000-8000-' || lpad(to_hex(${i}), 12, '0'))::uuid`;
const campaignId = (i: SQL) =>
  sql`('00000000-0000-4000-8000-' || lpad(to_hex(${i}), 12, '0'))::uuid`;
const campaignOf = (i: SQL) => campaignId(sql`1 + ${i} % ${SESSIONS / 10}`);
const runStatus = (i: SQL) =>
  sql`case when ${i} % ${ACTIVE} = 0
    then (case when ${i} % ${3 * ACTIVE} = 0 then 'detecting' else 'summarizing' end)
    else 'done' end`;
const held = (i: SQL) => sql`(${i} % ${ACTIVE} = 0 and ${i} % ${3 * ACTIVE} <> 0)`;

async function seedLargeInstall(): Promise<void> {
  const i = sql`i`;
  await db.execute(sql`
    insert into campaigns (id, name)
    select ${campaignId(sql`c`)}, 'Campaign ' || c from generate_series(1, ${SESSIONS / 10}) c
  `);
  await db.execute(sql`
    insert into sessions (id, campaign_id, channel_id, session_dir, status, started_at, active_run_id)
    select 's' || i, ${campaignOf(i)}, 'channel', '/media', ${runStatus(i)},
      now() - make_interval(mins => i),
      case when i % ${ACTIVE} = 0 then ${runId(i)} end
    from generate_series(1, ${SESSIONS}) i
  `);
  await db.execute(sql`
    insert into processing_runs (id, session_id, kind, status, created_at, updated_at, finished_at,
      waiting_for, waiting_since)
    select ${runId(i)}, 's' || i, 'recording', ${runStatus(i)},
      now() - interval '1 day', now() - interval '3 hours',
      case when i % ${ACTIVE} = 0 then null else now() - interval '1 day' end,
      case when ${held(i)} then 'recaps_no_model' end,
      case when ${held(i)} then now() - interval '3 hours' end
    from generate_series(1, ${SESSIONS}) i
  `);
  // Every finished session's world update is applied, except one in a
  // hundred, which is pending and has not moved for three hours. Some
  // campaigns' newest session has none at all: the job that should have
  // taken it was lost before its first attempt.
  await db.execute(sql`
    insert into world_updates (session_id, campaign_id, status, updated_at)
    select id, campaign_id, case when right(id, 2) = '13' then 'pending' else 'done' end,
      now() - interval '3 hours'
    from sessions
    where status = 'done'
      and not (substr(id, 2)::int <= ${SESSIONS / 10} and substr(id, 2)::int % 70 = 0)
  `);
  // Finished jobs pg-boss keeps: clip jobs, and one advance job per run.
  await db.execute(sql`
    insert into pgboss.job (name, data, state, created_on, started_on, completed_on,
      heartbeat_seconds, policy)
    select ${JOB_QUEUES.transcribeSegment},
      jsonb_build_object('runId', ${runId(sql`1 + j % ${SESSIONS}`)}, 'segmentId', 'clip-' || j),
      'completed'::pgboss.job_state, now() - interval '2 days', now() - interval '2 days', now() - interval '2 days',
      60, 'standard'
    from generate_series(1, ${FINISHED_CLIP_JOBS}) j
    union all
    select ${JOB_QUEUES.advanceProcessingRun}, jsonb_build_object('runId', ${runId(i)}),
      'completed'::pgboss.job_state, now() - interval '2 days', now() - interval '2 days', now() - interval '2 days',
      60, 'standard'
    from generate_series(1, ${SESSIONS}) i
  `);
  // Live jobs: a delayed wake-up for half the held runs, a running detection
  // job for each run finding speakers, and a queued world job for one
  // campaign in five.
  await db.execute(sql`
    insert into pgboss.job (name, data, state, start_after, started_on, heartbeat_on,
      heartbeat_seconds, policy, singleton_key)
    select ${JOB_QUEUES.advanceProcessingRun}, jsonb_build_object('runId', ${runId(i)}),
      'created'::pgboss.job_state, now() + interval '5 minutes', null, null, 60, 'standard', null
    from generate_series(1, ${SESSIONS}) i where ${held(i)} and i % ${2 * ACTIVE} = 0
    union all
    select ${JOB_QUEUES.detectSpeakers}, jsonb_build_object('runId', ${runId(i)}),
      'active'::pgboss.job_state, now() - interval '3 hours', now() - interval '3 hours', now(), 60, 'standard', null
    from generate_series(1, ${SESSIONS}) i where i % ${3 * ACTIVE} = 0
    union all
    select ${JOB_QUEUES.updateCampaignWorld}, jsonb_build_object('campaignId', id),
      'created'::pgboss.job_state, now(), null, null, 60, 'stately', id::text
    from campaigns where right(id::text, 1) in ('5', 'a')
  `);
  await db.execute(sql`analyze`);
}

interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  Schema?: string;
  "Actual Loops": number;
  "Workers Launched"?: number;
  Plans?: PlanNode[];
}

// Each scan in the plan with how many times it ran. A parallel scan runs once
// in each process of its Gather, so its loops are divided by them.
function* scans(node: PlanNode, processes = 1): Generator<{ node: PlanNode; runs: number }> {
  yield { node, runs: node["Actual Loops"] / processes };
  const gathers = node["Node Type"] === "Gather" || node["Node Type"] === "Gather Merge";
  const inner = gathers ? 1 + (node["Workers Launched"] ?? 0) : processes;
  for (const child of node.Plans ?? []) yield* scans(child, inner);
}

// Runs the query under EXPLAIN ANALYZE, as the application does (JIT off),
// and returns how many times each scan of pg-boss's job table ran.
async function jobScanRuns(query: SQL): Promise<number[]> {
  const [row] = await readWithoutJit<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    sql`explain (analyze, verbose, format json) ${query}`,
  );
  return [...scans(row!["QUERY PLAN"][0].Plan)]
    .filter(({ node }) => node.Schema === "pgboss" && node["Relation Name"]?.startsWith("job"))
    .map(({ runs }) => runs);
}

describe("the admin failures queries on a large install", () => {
  it("read pg-boss's job table at most once per query", async () => {
    await seedLargeInstall();

    // The seed's held runs whose job was lost, and its pending world updates
    // (and newest sessions with none) of campaigns with no world job, are
    // stuck.
    const problems = await listSessionProblems();
    expect(problems.filter((problem) => problem.kind === "stuck").length).toBeGreaterThan(0);
    const stuckWorld = await listStuckWorldUpdates();
    expect(stuckWorld.some((entry) => entry.stage === "pending")).toBe(true);
    expect(stuckWorld.some((entry) => entry.stage === "not-started")).toBe(true);
    expect(await countOpenSessionProblems()).toBeGreaterThan(problems.length);

    for (const query of [
      openSessionProblemsCountQuery(),
      sessionProblemsQuery(),
      stuckWorldUpdatesListQuery(),
    ]) {
      const runs = await jobScanRuns(query);
      // The job checks did run (not skipped by an empty seed)...
      expect(runs.some((count) => count > 0)).toBe(true);
      // ...and none of them once per run or world update. (A parallel scan
      // whose leader took no part counts less than once.)
      expect(Math.max(...runs)).toBeLessThanOrEqual(1);
    }
  }, 120_000);

  it("turns JIT off for its own transaction only", async () => {
    // pg_settings names where a value came from: SET and SET LOCAL show as
    // "session", whatever the server's own setting is.
    const jit = sql`select setting, source from pg_settings where name = 'jit'`;
    const [inside] = await readWithoutJit<{ setting: string; source: string }>(jit);
    expect(inside).toEqual({ setting: "off", source: "session" });
    // Afterwards no pooled connection keeps it (a plain SET would).
    const outside = await Promise.all(
      Array.from({ length: 10 }, () => db.execute<{ setting: string; source: string }>(jit)),
    );
    for (const [row] of outside) expect(row?.source).not.toBe("session");
  });
});
