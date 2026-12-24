import { sql } from "drizzle-orm";
import { db, TimeLimitedDb } from "./client.ts";
import { READ_ONLY_QUERY, readOnlyError } from "./connection-errors.ts";
import { PG_BOSS_SCHEMA, type ActiveJob } from "./jobs.ts";

// What the worker needs to sit out a database outage without spending its
// jobs' attempts (the worker's database-outage.ts).

// A connection of its own: the others may be waiting on one that died.
const watchDb = new TimeLimitedDb({ timeoutMs: 10_000, connections: 1 });

// Rejects unless the database answers within ten seconds and takes changes.
export async function pingDatabase(): Promise<void> {
  const [row] = await watchDb.run((watch) =>
    watch.execute<{ read_only: boolean }>(sql.raw(READ_ONLY_QUERY)),
  );
  if (!row?.read_only) return;
  // The next try connects anew: this connection may stay read only, and the
  // address lead to another server by then.
  await watchDb.close();
  throw readOnlyError();
}

const pgBoss = sql.raw(PG_BOSS_SCHEMA);

// What pg-boss's supervisor writes when it fails a job whose worker said
// nothing for too long: the worker died, or couldn't reach the database.
const LAPSED_OUTPUTS = sql`('job heartbeat timeout', 'job timed out')`;

// Renews this worker's claims on the jobs it is still running, right after the
// database is back. pg-boss's supervisor would find their heartbeats lapsed
// and fail them, and may just have: a job it put back to retry is taken again,
// unless another worker already did.
export async function renewJobClaims(jobs: ActiveJob[]): Promise<void> {
  if (jobs.length === 0) return;
  const held = JSON.stringify(
    jobs.map((job) => ({ name: job.name, id: job.id, retry_count: job.retryCount })),
  );
  await watchDb.run((watch) =>
    watch.execute(sql`
      update ${pgBoss}.job j
      set state = 'active', output = null,
        heartbeat_on = case when j.heartbeat_seconds is null then null else ${pgBoss}.job_now() end
      from json_to_recordset(${held}::text::json) as held (name text, id uuid, retry_count int)
      where j.name = held.name and j.id = held.id and j.retry_count = held.retry_count
        and (
          j.state = 'active'
          or (
            j.state = 'retry' and j.started_on is not null
            and j.output -> 'value' ->> 'message' in ${LAPSED_OUTPUTS}
            and not (j.policy = 'stately' and exists (
              select 1 from ${pgBoss}.job other
              where other.name = j.name and other.state = 'active'
                and coalesce(other.singleton_key, '') = coalesce(j.singleton_key, '')
            ))
          )
        )
    `),
  );
}

// How often a job may be put back after its last attempt lapsed. A bound, so
// that work which kills its worker each time still ends as a failure.
export const LAPSED_PUT_BACKS = 3;

// Called for a job in a dead-letter queue, before its work is given up. When
// its last attempt didn't fail but lapsed, the worker or the database went
// away under it, which says nothing about the work: the job goes back to its
// queue for one more attempt. True when nothing is to be given up, also when
// an earlier delivery already put it back, or other work of a stately queue
// (one job per campaign) goes on in its place.
export async function putBackLapsedJob(
  deadLetterQueue: string,
  deadLetterId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [job] = await tx.execute<{ name: string; id: string; live: boolean; other: boolean }>(sql`
      select j.name, j.id, j.state < 'completed' as live,
        j.policy = 'stately' and exists (
          select 1 from ${pgBoss}.job other
          where other.name = j.name and other.id <> j.id and other.state < 'completed'
            and coalesce(other.singleton_key, '') = coalesce(j.singleton_key, '')
        ) as other
      from ${pgBoss}.job dead
      join ${pgBoss}.job j on j.name = dead.source_name and j.id = dead.source_id
      where dead.name = ${deadLetterQueue} and dead.id = ${deadLetterId}
        and dead.source_output -> 'value' ->> 'message' in ${LAPSED_OUTPUTS}
      for update of j
    `);
    if (!job) return false;
    if (job.live || job.other) return true;
    const back = await tx.execute(sql`
      update ${pgBoss}.job j
      set state = 'retry', retry_limit = j.retry_limit + 1, completed_on = null,
        start_after = ${pgBoss}.job_now()
      from ${pgBoss}.queue q
      where j.name = ${job.name} and j.id = ${job.id} and j.state = 'failed'
        and q.name = j.name and j.retry_limit < q.retry_limit + ${LAPSED_PUT_BACKS}
      returning j.id
    `);
    return back.length > 0;
  });
}
