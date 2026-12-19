import { and, asc, eq, lte, ne, sql } from "drizzle-orm";
import { db } from "./client.ts";
import { aiOutages, aiProviders } from "./schema.ts";

// A provider Libby cannot reach, and when to look at it next. See ai_outages
// in schema.ts and the worker's outage.ts, which owns the probing rules.
export interface AiOutage {
  providerId: string;
  baseUrl: string;
  error: string;
  startedAt: Date;
  probes: number;
  nextProbeAt: Date;
  probeStartedAt: Date | null;
}

export async function getAiOutage(providerId: string): Promise<AiOutage | null> {
  const [row] = await db.select().from(aiOutages).where(eq(aiOutages.providerId, providerId));
  return row ?? null;
}

// Records that a provider stopped answering, unless that is already known.
// `began` is true for the one call that starts the outage, so it is logged
// once however many jobs notice it. An outage recorded for another address
// is replaced: the admin moved the provider.
export async function beginAiOutage(input: {
  providerId: string;
  baseUrl: string;
  error: string;
  startedAt: Date;
  nextProbeAt: Date;
}): Promise<{ began: boolean; outage: AiOutage }> {
  const [inserted] = await db
    .insert(aiOutages)
    .values({ ...input, probes: 0, probeStartedAt: null })
    .onConflictDoUpdate({
      target: aiOutages.providerId,
      set: {
        baseUrl: sql`excluded.base_url`,
        error: sql`excluded.error`,
        startedAt: sql`excluded.started_at`,
        probes: 0,
        nextProbeAt: sql`excluded.next_probe_at`,
        probeStartedAt: null,
      },
      setWhere: ne(aiOutages.baseUrl, sql`excluded.base_url`),
    })
    .returning();
  if (inserted) return { began: true, outage: inserted };
  const existing = await getAiOutage(input.providerId);
  if (existing) return { began: false, outage: existing };
  // Ended between the two statements: the provider answered meanwhile.
  return beginAiOutage(input);
}

// Claims the next probe of a provider for this worker. Only one claim
// succeeds per probe: the row must still have the probe count the caller saw
// and be due.
export async function claimAiOutageProbe(
  providerId: string,
  probes: number,
  now: Date,
  nextProbeAt: Date,
): Promise<boolean> {
  const rows = await db
    .update(aiOutages)
    .set({ probes: probes + 1, nextProbeAt, probeStartedAt: now })
    .where(
      and(
        eq(aiOutages.providerId, providerId),
        eq(aiOutages.probes, probes),
        lte(aiOutages.nextProbeAt, now),
      ),
    )
    .returning({ providerId: aiOutages.providerId });
  return rows.length > 0;
}

// Ends a provider's outage. Returns when it started for the one call that
// ended it, null when it was already over.
export async function endAiOutage(providerId: string): Promise<Date | null> {
  const [row] = await db
    .delete(aiOutages)
    .where(eq(aiOutages.providerId, providerId))
    .returning({ startedAt: aiOutages.startedAt });
  return row?.startedAt ?? null;
}

export interface AiOutageSummary {
  providerId: string;
  providerName: string;
  baseUrl: string;
  error: string;
  startedAt: Date;
  probes: number;
  nextProbeAt: Date;
}

// Every provider Libby cannot reach right now, oldest outage first, for an
// admin view beside listAiSettingsWaits (whose outage rows are the work held
// by these).
export async function listAiOutages(): Promise<AiOutageSummary[]> {
  return db
    .select({
      providerId: aiOutages.providerId,
      providerName: aiProviders.name,
      baseUrl: aiOutages.baseUrl,
      error: aiOutages.error,
      startedAt: aiOutages.startedAt,
      probes: aiOutages.probes,
      nextProbeAt: aiOutages.nextProbeAt,
    })
    .from(aiOutages)
    .innerJoin(aiProviders, eq(aiProviders.id, aiOutages.providerId))
    .orderBy(asc(aiOutages.startedAt));
}
