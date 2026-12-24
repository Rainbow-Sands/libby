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
  "Actual Rows": number;
  "Rows Removed by Filter"?: number;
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

// The rows a scan read each time it ran. Postgres rounds them, so less than one in
// two is none.
const rowsPerLoop = (node: PlanNode) => node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0);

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
    // A hundred quiet uploads wait for two tracks each to be cut, one in ten of
    // them for one without a job, in a queue that still moves.
    const uploaded = sql`i % ${ACTIVE} = 7`;
    await db.execute(sql`
      update processing_runs r set status = 'transcribing', finished_at = null
      from generate_series(1, ${SESSIONS}) i where r.id = ${runId(sql`i`)} and ${uploaded}`);
    await db.execute(sql`
      update sessions s set status = 'transcribing', source = 'tracks', active_run_id = ${runId(sql`i`)}
      from generate_series(1, ${SESSIONS}) i where s.id = 's' || i and ${uploaded}`);
    await db.execute(sql`
      insert into session_segments (session_id, segment_id, transcription_run_id, user_id, username,
        audio_object_key, recorded_at, audio_status, updated_at)
      select 's' || i, 'track-' || t, ${runId(sql`i`)}, 'u', 'u', 'audio/' || i,
        '2026-01-01T20:00:00.000Z', 'recording', now() - interval '3 hours'
      from generate_series(1, ${SESSIONS}) i cross join generate_series(1, 2) t where ${uploaded}`);
    await db.execute(sql`
      insert into pgboss.job (name, data, state, started_on, heartbeat_on, heartbeat_seconds, policy)
      select ${JOB_QUEUES.splitTrack},
        jsonb_build_object('runId', ${runId(sql`i`)}, 'segmentId', 'track-' || t),
        (case when i = 7 then 'active' else 'created' end)::pgboss.job_state,
        case when i = 7 then now() - interval '2 hours' end, case when i = 7 then now() end, 60, 'standard'
      from generate_series(1, ${SESSIONS}) i cross join generate_series(1, 2) t
      where ${uploaded} and not (t = 2 and i % ${10 * ACTIVE} = 7 + ${ACTIVE})`);
    await db.execute(sql`analyze`);

    // The seed's held runs whose job was lost, and its pending world updates
    // (and newest sessions with none) of campaigns with no world job, are
    // stuck.
    const problems = await listSessionProblems();
    expect(problems.filter((problem) => problem.kind === "stuck").length).toBeGreaterThan(0);
    expect(problems.filter((problem) => problem.step === "transcribing")).toHaveLength(10);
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

  it("stay cheap with billing on and hundreds of sessions waiting for it", async () => {
    await seedLargeInstall();
    // One DM per campaign, one in ten with access for hours; and in one
    // campaign in ten, its newest three sessions parked.
    await db.execute(sql`
      insert into users (id, username, dm_free_access_since)
      select 'dm-' || c, 'dm-' || c, case when c % 10 = 0 then now() - interval '9 hours' end
      from generate_series(1, ${SESSIONS / 10}) c`);
    await db.execute(sql`
      insert into campaign_members (campaign_id, user_id, role)
      select ${campaignId(sql`c`)}, 'dm-' || c, 'dm' from generate_series(1, ${SESSIONS / 10}) c`);
    const parked = sql`i % ${ACTIVE} <> 0 and i <= ${(SESSIONS / 10) * 3} and i % 10 in (3, 9)`;
    await db.execute(sql`
      update processing_runs r set status = 'summarizing', finished_at = null,
        billing_waiting_since = now() - interval '1 day'
      from generate_series(1, ${SESSIONS}) i where r.id = ${runId(sql`i`)} and ${parked}`);
    await db.execute(sql`
      update sessions s set status = 'summarizing', active_run_id = ${runId(sql`i`)}
      from generate_series(1, ${SESSIONS}) i where s.id = 's' || i and ${parked}`);
    // A clip for every session, so reading them all once per run would show.
    await db.execute(sql`
      insert into session_segments (session_id, segment_id, transcription_run_id, user_id, username,
        audio_object_key, recorded_at, audio_status, transcription_status)
      select 's' || i, 'clip', ${runId(sql`i`)}, 'u', 'u', 'audio/' || i, '2026-01-01T20:00:00.000Z', 'ready', 'completed'
      from generate_series(1, ${SESSIONS}) i`);
    // One session in fifty is a room recording with named voices, whose
    // names are compared with its recap's.
    await db.execute(sql`update sessions set source = 'room' where id like '%13' or id like '%57'`);
    await db.execute(sql`
      insert into session_speakers (session_id, label, position, talk_seconds, turns, samples, guest_name)
      select id, 'speaker:' || n, n, 60, '[]', '[]', 'Guest ' || n
      from sessions cross join generate_series(1, 5) n where source = 'room'`);
    await db.execute(sql`
      update processing_runs set transcript_naming = 'earlier', recap_naming = 'earlier'
      where session_id in (select id from sessions where source = 'room')`);
    await db.execute(sql`analyze`);

    process.env.PADDLE_PRICE_ID = "pri_test";
    try {
      for (const query of [openSessionProblemsCountQuery(), sessionProblemsQuery()]) {
        const [row] = await readWithoutJit<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
          sql`explain (analyze, verbose, format json) ${query}`,
        );
        const all = [...scans(row!["QUERY PLAN"][0].Plan)];
        const of = (schema: string) => all.filter(({ node }) => node.Schema === schema);
        const jobRuns = of("pgboss").map(({ runs }) => runs);
        expect(Math.max(...jobRuns)).toBeLessThanOrEqual(1);
        // Nothing reads a whole table once per waiting session. (Postgres may
        // scan the tables this seed leaves empty.)
        const seeded = ["sessions", "processing_runs", "session_segments", "users"];
        seeded.push("campaign_members", "world_updates", "session_speakers");
        const often = of("public")
          .filter(({ node, runs }) => node["Node Type"] === "Seq Scan" && runs > 5)
          .map(({ node }) => node["Relation Name"])
          .filter((table) => seeded.includes(table!));
        expect(often).toEqual([]);
      }
    } finally {
      delete process.env.PADDLE_PRICE_ID;
    }
  }, 120_000);

  it.each(["noted", "unknown"])(
    "counts gaps without reading every clip of the finished sessions (%s)",
    async (lists) => {
      const [sessions, clips] = [300, 200];
      const gap = sql`(i % 10 = 0 and c <= 2)`;
      await db.execute(sql`insert into campaigns (id, name) values (${campaignId(sql`1`)}, 'One')`);
      await db.execute(sql`
        insert into sessions (id, campaign_id, channel_id, session_dir, status, started_at)
        select 's' || i, ${campaignId(sql`1`)}, 'channel', '/media', 'done', now() - make_interval(days => i)
        from generate_series(1, ${sessions}) i`);
      await db.execute(sql`
        insert into processing_runs (id, session_id, kind, status, finished_at)
        select ${runId(sql`i`)}, 's' || i, 'recording', 'done', now() from generate_series(1, ${sessions}) i`);
      await db.execute(sql`
        insert into session_segments (session_id, segment_id, transcription_run_id, user_id, username,
          audio_object_key, recorded_at, audio_status, transcription_status, transcribed_at, created_at)
        select 's' || i, 'clip-' || c, ${runId(sql`i`)}, 'u', 'u', 'audio/' || c, '2026-01-01T20:00:00.000Z',
          'ready', case when ${gap} then 'failed' else 'completed' end,
          now() - interval '2 days', now() - interval '2 days'
        from generate_series(1, ${sessions}) i cross join generate_series(1, ${clips}) c`);
      await db.execute(sql`
        insert into session_artifacts (session_id, generated_by_run_id, kind, bucket, object_key,
          content_type, format_version, byte_size, sha256, is_current, created_at, gap_segment_ids)
        select 's' || i, ${runId(sql`i`)}, 'transcript', 'artifacts', 't/' || i, 'application/json', 1, 1,
          repeat('0', 64), true, now() - interval '1 day',
          case when ${lists === "unknown"} then null
            when i % 10 = 0 then array['clip-1', 'clip-2'] else '{}'::text[] end
        from generate_series(1, ${sessions}) i`);
      await db.execute(sql`analyze`);

      expect(await countOpenSessionProblems()).toBe(
        sessions / 10 + (await listStuckWorldUpdates()).length,
      );
      const [row] = await readWithoutJit<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
        sql`explain (analyze, verbose, format json) ${openSessionProblemsCountQuery()}`,
      );
      const reads = [...scans(row!["QUERY PLAN"][0].Plan)].filter(
        ({ node }) => node["Relation Name"] === "session_segments",
      );
      expect(reads.some(({ node }) => node["Actual Loops"] >= sessions)).toBe(true);
      const total = reads.reduce(
        (sum, { node }) => sum + rowsPerLoop(node) * node["Actual Loops"],
        0,
      );
      expect(total).toBeLessThan(sessions);
    },
  );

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
