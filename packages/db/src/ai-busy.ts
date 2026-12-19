import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "./client.ts";
import type { AiHeldJob } from "./domain.ts";
import { aiBusyProviders, aiProviders } from "./schema.ts";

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
    })
    .from(aiBusyProviders)
    .innerJoin(aiProviders, eq(aiProviders.id, aiBusyProviders.providerId))
    .orderBy(asc(aiBusyProviders.lastRejectedAt));
}
