import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import { slowHoldsSql } from "./ai-slow.ts";
import { db } from "./client.ts";
import { AI_BUSY_WAIT_REASONS, aiHeldJob, type AiHeldJob } from "./domain.ts";
import {
  aiBusyProviders,
  aiModelAssignments,
  aiProviders,
  processingRuns,
  sessions,
  worldUpdates,
} from "./schema.ts";

// A provider that answers 429 Too Many Requests to one job's requests. See ai_busy_providers in
// schema.ts and the worker's busy.ts, which owns the rules: this module only
// reads the row and applies changes one at a time.
export interface AiBusy {
  providerId: string;
  job: AiHeldJob;
  baseUrl: string;
  error: string;
  strikes: number;
  holds: number;
  lastRejectedAt: Date;
  heldSince: Date | null;
  busyUntil: Date | null;
  releaseAt: Date | null;
  queuedUntil: Date | null;
}

// How long a busy row nothing has touched stays meaningful, as the worker's
// staleBusy (busy.ts, BUSY_STRIKE_WINDOW_SECONDS) counts it: after this, with
// its hold and every turn it gave out long past, its work finished or gave
// up, and the next request to the provider for that job drops the row.
// aiBusyHoldingSql uses it too.
export const AI_BUSY_STALE_MS = 10 * 60 * 1000;

// Whether a provider is busy for one job and holding work that needs it now,
// for a row of ai_busy_providers in SQL on the database's clock in UTC (see
// clock.ts). listAiBusy gives it as `holding` and countOpenSessionProblems
// counts the rows it is true for. A row holds work when it is:
// - past a single strike (held_since),
// - not stale (as the worker's staleBusy counts it), and
// - still holding something: a held job has a turn still to come, or the
//   request let through has yet to answer (busy_until, queued_until or
//   release_at ahead; recap links keep no wait of their own, so their turns
//   are all that shows them), or a session's run or pending world update is
//   still waiting on this provider for this job (waiting_for is the job's
//   busy reason and the job goes to this provider now, as the failures page
//   counts it). A slow hold waits under the same reason but is listed on
//   its own (ai-slow.ts), so it holds nothing here. (A held run whose job
//   was lost is listed as stuck only after two quiet hours, long after its
//   busy row has gone stale unless the provider is still busy for other
//   work, so it needs no rule of its own.)
// Once the last held work has resumed and its turn has passed, the row holds
// nothing, though it stays for the worker's rules until an answer ends it or
// it goes stale. Only reading, so a 429 arriving meanwhile is never lost.
const busyReasons = sql.join(
  AI_BUSY_WAIT_REASONS.map((reason) => sql`${reason}`),
  sql`, `,
);
const heldJob = sql.join(
  [
    sql`case held_wait.reason`,
    ...AI_BUSY_WAIT_REASONS.map((reason) => sql`when ${reason} then ${aiHeldJob(reason)}`),
    sql`end`,
  ],
  sql` `,
);

// The provider and job of every run (a session's active one) and pending
// world update held for a busy provider, other than slow holds: the provider the job goes to now, the campaign's override, else
// the default (as the failures page's heldPerProviderJob counts it). Uncorrelated, so it is
// worked out once per query however many busy rows there are, and the
// partial indexes on waiting_for keep it to the held rows. Every table is
// aliased, so it reads the same in any outer query.
const busyHeldWorkSql = sql`
  select coalesce(campaign_model.provider_id, default_model.provider_id) as provider_id, held.job
  from (
    select held_session.campaign_id, held_session.id as session_id, 'run' as stage,
      held_run.waiting_for as reason
    from ${processingRuns} held_run
    join ${sessions} held_session on held_session.active_run_id = held_run.id
    where held_run.waiting_for in (${busyReasons})
    union all
    select held_world.campaign_id, held_world.session_id, 'world', held_world.waiting_for
    from ${worldUpdates} held_world
    where held_world.status = 'pending' and held_world.waiting_for in (${busyReasons})
  ) held_wait
  cross join lateral (select ${heldJob} as job) held
  left join ${aiModelAssignments} campaign_model
    on campaign_model.campaign_id = held_wait.campaign_id and campaign_model.job = held.job
  left join ${aiModelAssignments} default_model
    on default_model.campaign_id is null and default_model.job = held.job
  where not exists (
    select 1 from (${slowHoldsSql()}) slow
    where slow.stage = held_wait.stage and slow.session_id = held_wait.session_id
  )
`;

export const aiBusyHoldingSql: SQL<boolean> = sql<boolean>`coalesce((
  ${aiBusyProviders.heldSince} is not null
  and greatest(
    ${aiBusyProviders.lastRejectedAt},
    ${aiBusyProviders.busyUntil},
    ${aiBusyProviders.queuedUntil}
  ) >= (clock_timestamp() at time zone 'UTC') - make_interval(secs => ${AI_BUSY_STALE_MS / 1000})
  and (
    greatest(
      ${aiBusyProviders.busyUntil},
      ${aiBusyProviders.releaseAt},
      ${aiBusyProviders.queuedUntil}
    ) > (clock_timestamp() at time zone 'UTC')
    or (${aiBusyProviders.providerId}, ${aiBusyProviders.job}) in (
      select busy_held.provider_id, busy_held.job from (${busyHeldWorkSql}) busy_held
    )
  )
), false)`;

function busyKey(providerId: string, job: AiHeldJob) {
  return and(eq(aiBusyProviders.providerId, providerId), eq(aiBusyProviders.job, job));
}

export async function getAiBusy(providerId: string, job: AiHeldJob): Promise<AiBusy | null> {
  const [row] = await db.select().from(aiBusyProviders).where(busyKey(providerId, job));
  return row ?? null;
}

// Applies one change to a provider's busy row for one job: `change` gets the row as it
// stands (null when there is none) and returns the row to keep (null deletes
// it) and a result for the caller. Changes to one row run one at a time
// under a transaction-scoped advisory lock, so two workers that see 429s at
// once both count, and only one job wins each release. Keep `change` pure:
// it runs inside the transaction.
export async function updateAiBusy<T>(
  providerId: string,
  job: AiHeldJob,
  change: (current: AiBusy | null) => { next: AiBusy | null; result: T },
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`ai_busy:${providerId}:${job}`}))`,
    );
    const [current] = await tx.select().from(aiBusyProviders).where(busyKey(providerId, job));
    const { next, result } = change(current ?? null);
    if (!next) {
      if (current) {
        await tx.delete(aiBusyProviders).where(busyKey(providerId, job));
      }
    } else if (current) {
      const { providerId: _id, job: _job, ...values } = next;
      await tx.update(aiBusyProviders).set(values).where(busyKey(providerId, job));
    } else {
      await tx.insert(aiBusyProviders).values({ ...next, providerId, job });
    }
    return result;
  });
}

export interface AiBusySummary extends AiBusy {
  providerName: string;
  // Whether it is holding work now (aiBusyHoldingSql).
  holding: boolean;
}

// Every provider that is answering 429s, busy ones and single strikes alike,
// oldest first, beside listAiOutages for the admin AI page.
export async function listAiBusy(): Promise<AiBusySummary[]> {
  return db
    .select({
      providerId: aiBusyProviders.providerId,
      job: aiBusyProviders.job,
      providerName: aiProviders.name,
      baseUrl: aiBusyProviders.baseUrl,
      error: aiBusyProviders.error,
      strikes: aiBusyProviders.strikes,
      holds: aiBusyProviders.holds,
      lastRejectedAt: aiBusyProviders.lastRejectedAt,
      heldSince: aiBusyProviders.heldSince,
      busyUntil: aiBusyProviders.busyUntil,
      releaseAt: aiBusyProviders.releaseAt,
      queuedUntil: aiBusyProviders.queuedUntil,
      holding: aiBusyHoldingSql,
    })
    .from(aiBusyProviders)
    .innerJoin(aiProviders, eq(aiProviders.id, aiBusyProviders.providerId))
    .orderBy(asc(aiBusyProviders.lastRejectedAt));
}
