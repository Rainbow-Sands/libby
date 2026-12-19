import { and, asc, eq, getTableColumns, lte, sql } from "drizzle-orm";
import { db } from "./client.ts";
import type { AiHeldJob } from "./domain.ts";
import { aiOutages, aiProviders } from "./schema.ts";

// A provider Libby cannot reach for one job, and when to look at it next.
// See ai_outages in schema.ts and the worker's outage.ts, which owns the
// probing rules.
export interface AiOutage {
  providerId: string;
  job: AiHeldJob;
  baseUrl: string;
  error: string;
  startedAt: Date;
  probes: number;
  nextProbeAt: Date;
  probeStartedAt: Date | null;
  // A probe got an answer: held work may try its own requests.
  answeredAt: Date | null;
}

function outageKey(providerId: string, job: AiHeldJob) {
  return and(eq(aiOutages.providerId, providerId), eq(aiOutages.job, job));
}

export async function getAiOutage(providerId: string, job: AiHeldJob): Promise<AiOutage | null> {
  const [row] = await db.select().from(aiOutages).where(outageKey(providerId, job));
  return row ?? null;
}

// Records that a provider stopped answering, in one statement. `began` is
// true for the one call that starts the outage, so it is logged once however
// many jobs notice it. A provider a probe found answering but whose requests
// still fail goes back to being down without starting a new outage, so it
// keeps its start (for the upper bound on held work) and its probe backoff.
// An outage recorded for another address is replaced: the admin moved the
// provider. (checkAiService ends such an outage before the new address is
// tried, so that only happens in a race, and is not logged again.)
export async function beginAiOutage(input: {
  providerId: string;
  job: AiHeldJob;
  baseUrl: string;
  error: string;
  startedAt: Date;
  nextProbeAt: Date;
}): Promise<{ began: boolean; outage: AiOutage }> {
  const moved = sql`${aiOutages.baseUrl} <> excluded.base_url`;
  const [row] = await db
    .insert(aiOutages)
    .values({ ...input, probes: 0, probeStartedAt: null, answeredAt: null })
    .onConflictDoUpdate({
      target: [aiOutages.providerId, aiOutages.job],
      set: {
        baseUrl: sql`excluded.base_url`,
        error: sql`case when ${moved} then excluded.error else ${aiOutages.error} end`,
        startedAt: sql`case when ${moved} then excluded.started_at else ${aiOutages.startedAt} end`,
        probes: sql`case when ${moved} then 0 else ${aiOutages.probes} end`,
        nextProbeAt: sql`case when ${moved} then excluded.next_probe_at else ${aiOutages.nextProbeAt} end`,
        probeStartedAt: sql`case when ${moved} then null else ${aiOutages.probeStartedAt} end`,
        answeredAt: null,
      },
    })
    // xmax is 0 only on a row this statement inserted, which tells the job
    // that began the outage from those that joined it, even within the same
    // millisecond.
    .returning({ ...getTableColumns(aiOutages), inserted: sql<boolean>`xmax = 0` });
  if (!row)
    throw new Error(`Could not record the ${input.job} outage of provider ${input.providerId}`);
  const { inserted, ...outage } = row;
  return { began: inserted, outage };
}

// A probe got an answer: let held work try its own requests.
export async function markAiOutageAnswered(
  providerId: string,
  job: AiHeldJob,
  now: Date,
): Promise<void> {
  await db.update(aiOutages).set({ answeredAt: now }).where(outageKey(providerId, job));
}

// Claims the next probe of a provider for this worker. Only one claim
// succeeds per probe: the row must still have the probe count the caller saw
// and be due.
export async function claimAiOutageProbe(
  providerId: string,
  job: AiHeldJob,
  probes: number,
  now: Date,
  nextProbeAt: Date,
): Promise<boolean> {
  const rows = await db
    .update(aiOutages)
    .set({ probes: probes + 1, nextProbeAt, probeStartedAt: now })
    .where(
      and(
        outageKey(providerId, job),
        eq(aiOutages.probes, probes),
        lte(aiOutages.nextProbeAt, now),
      ),
    )
    .returning({ providerId: aiOutages.providerId });
  return rows.length > 0;
}

// Ends a provider's outage once a real request got an answer. Returns when it
// started for the one call that ended it, null when it was already over.
export async function endAiOutage(providerId: string, job: AiHeldJob): Promise<Date | null> {
  const [row] = await db
    .delete(aiOutages)
    .where(outageKey(providerId, job))
    .returning({ startedAt: aiOutages.startedAt });
  return row?.startedAt ?? null;
}

export interface AiOutageSummary {
  providerId: string;
  job: AiHeldJob;
  providerName: string;
  baseUrl: string;
  error: string;
  startedAt: Date;
  probes: number;
  nextProbeAt: Date;
  probeStartedAt: Date | null;
  answeredAt: Date | null;
}

// Every provider and job Libby cannot reach right now, oldest outage first, for the
// admin AI page beside listAiSettingsWaits (whose outage rows are the work
// held by these).
export async function listAiOutages(): Promise<AiOutageSummary[]> {
  return db
    .select({
      providerId: aiOutages.providerId,
      job: aiOutages.job,
      providerName: aiProviders.name,
      baseUrl: aiOutages.baseUrl,
      error: aiOutages.error,
      startedAt: aiOutages.startedAt,
      probes: aiOutages.probes,
      nextProbeAt: aiOutages.nextProbeAt,
      probeStartedAt: aiOutages.probeStartedAt,
      answeredAt: aiOutages.answeredAt,
    })
    .from(aiOutages)
    .innerJoin(aiProviders, eq(aiProviders.id, aiOutages.providerId))
    .orderBy(asc(aiOutages.startedAt));
}
