import { and, asc, eq, gt, isNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
import { db } from "./client.ts";
import { STORAGE_WAIT_REASON, type StorageOperation } from "./domain.ts";
import { processingRuns, storageOutages, worldUpdates } from "./schema.ts";

// A bucket of the object storage that Libby can't read from, or write to.
// The worker's storage-outage.ts owns the rules.
export interface StorageOutage {
  bucket: string;
  operation: StorageOperation;
  error: string;
  startedAt: Date;
  checkedAt: Date;
}

// Every running worker checks each outage a few times a minute, so one unchecked
// for this long was left by a worker that died. Storage may be back since:
// nothing more is held for it, and it is shown only while it holds sessions.
export const STORAGE_OUTAGE_STALE_MS = 5 * 60_000;

// How long what a worker last said about the storage counts for the others: a
// few of its checks. While one can't reach it and another can, the storage isn't
// away; the trouble is the first worker's own.
const STORAGE_WORD_SECONDS = 60;

// The database's clock throughout: the workers' own may differ by minutes. One
// time for the whole statement, unlike utcClockTimestamp().
const now = sql<Date>`(now() at time zone 'UTC')`;
const lately = sql`${now} - make_interval(secs => ${STORAGE_WORD_SECONDS})`;

function outageKey(bucket: string, operation: StorageOperation) {
  return and(eq(storageOutages.bucket, bucket), eq(storageOutages.operation, operation));
}

export const currentStorageOutageSql = and(
  isNull(storageOutages.endedAt),
  gt(
    storageOutages.checkedAt,
    sql`${now} - make_interval(secs => ${STORAGE_OUTAGE_STALE_MS / 1000})`,
  ),
)!;

// Whether work last held for the storage at `heldAt` waits for an outage: one
// going on, or one that ended after that, so the work hasn't tried since. Else
// the storage answered then, all but the one object the work asked for. A worker
// that can't reach the storage while another can holds work for a moment too,
// until the other does it. Work that still waits ten minutes after it began to
// (`since`) has another trouble.
export function heldForOutageSql(heldAt: SQLWrapper, since: SQLWrapper) {
  return sql<boolean>`exists (select 1 from ${storageOutages}
    where ${storageOutages.endedAt} is null or ${storageOutages.endedAt} >= ${heldAt}
      or (${storageOutages.checkedAt} >= ${heldAt} - make_interval(secs => ${STORAGE_WORD_SECONDS})
        and ${since} >= ${now} - interval '10 minutes'))`;
}

export async function getStorageOutage(
  bucket: string,
  operation: StorageOperation,
): Promise<StorageOutage | null> {
  const [row] = await db
    .select()
    .from(storageOutages)
    .where(and(outageKey(bucket, operation), currentStorageOutageSql));
  return row ?? null;
}

// The outages the admin failures page shows: those going on, and one no worker
// checks any more while it still holds sessions, which nothing else would show.
export const shownStorageOutageSql = and(
  isNull(storageOutages.endedAt),
  or(
    currentStorageOutageSql,
    sql`exists (select 1 from ${processingRuns}
      where ${processingRuns.waitingFor} = ${STORAGE_WAIT_REASON})`,
    sql`exists (select 1 from ${worldUpdates}
      where ${worldUpdates.waitingFor} = ${STORAGE_WAIT_REASON} and ${worldUpdates.status} = 'pending')`,
  ),
)!;

// Oldest first.
export async function listStorageOutages(): Promise<StorageOutage[]> {
  return db
    .select()
    .from(storageOutages)
    .where(shownStorageOutageSql)
    .orderBy(asc(storageOutages.startedAt));
}

// Those left by a worker that died too, and those that ended while a worker
// still can't reach the storage, which needs to hear that others can.
export async function listStorageOutagesToCheck(): Promise<StorageOutage[]> {
  return db
    .select()
    .from(storageOutages)
    .where(or(isNull(storageOutages.endedAt), gt(storageOutages.checkedAt, lately)))
    .orderBy(asc(storageOutages.startedAt));
}

// What a worker that just found the storage not answering learns: it is the one
// that begins the outage ("began", so it is logged once however many see it),
// the outage goes on ("goes-on"), or there is none, because another worker had
// an answer just now ("others-reach-it").
export type StorageAway = "began" | "goes-on" | "others-reach-it";

// Records that `workerId` just found storage not answering. An outage left by a
// worker that died begins again: storage may have been back meanwhile.
export async function recordStorageOutage(
  bucket: string,
  operation: StorageOperation,
  error: string,
  workerId: string,
): Promise<StorageAway> {
  const o = storageOutages;
  const othersReachIt = sql`(${and(ne(o.answeredBy, workerId), gt(o.answeredAt, lately))}) is true`;
  const [row] = await db
    .insert(o)
    .values({ bucket, operation, error, startedAt: now, checkedAt: now })
    .onConflictDoUpdate({
      target: [o.bucket, o.operation],
      set: {
        error,
        checkedAt: now,
        startedAt: sql`case when (${currentStorageOutageSql}) or (${o.endedAt} is not null and ${othersReachIt})
          then ${o.startedAt} else ${now} end`,
        endedAt: sql`case when ${othersReachIt} then ${o.endedAt} end`,
      },
    })
    .returning({
      ended: sql<boolean>`${o.endedAt} is not null`,
      // Both set by this very statement.
      began: sql<boolean>`${o.checkedAt} = ${o.startedAt}`,
    });
  if (row!.ended) return "others-reach-it";
  return row!.began ? "began" : "goes-on";
}

// Records that storage answers `workerId`, which ends an outage of it. Returns
// when the outage began to the one call that ends it, null when it was over
// already.
export async function recordStorageAnswer(
  bucket: string,
  operation: StorageOperation,
  workerId: string,
): Promise<Date | null> {
  const o = storageOutages;
  // Another worker's recent answer stays: this one may fail again in a moment,
  // and then has to know that the other doesn't.
  const kept = sql`(${and(ne(o.answeredBy, workerId), gt(o.answeredAt, lately))}) is true`;
  const answered = {
    answeredAt: sql`case when ${kept} then ${o.answeredAt} else ${now} end`,
    answeredBy: sql`case when ${kept} then ${o.answeredBy} else ${workerId} end`,
  };
  const [ended] = await db
    .update(storageOutages)
    .set({ ...answered, endedAt: now })
    .where(and(outageKey(bucket, operation), isNull(storageOutages.endedAt)))
    .returning({ startedAt: storageOutages.startedAt });
  if (ended) return ended.startedAt;
  await db.update(storageOutages).set(answered).where(outageKey(bucket, operation));
  return null;
}
