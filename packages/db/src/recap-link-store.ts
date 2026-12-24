import { and, asc, desc, eq, inArray, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { firstTimeSql, mayRunAiSql } from "./billing-wait-sql.ts";
import { db, type DatabaseTransaction } from "./client.ts";
import { notesHoldLeftOutSql } from "./speaker-naming.ts";
import { listSpellingFixes } from "./spelling-fixes.ts";
import { correctSpellings } from "./spelling.ts";
import {
  sessions,
  worldPages,
  worldRecapLinkRuns,
  worldRecapLinks,
  worldUpdates,
} from "./schema.ts";
import type { RecapSections } from "./session-notes.ts";
import type { RecapLinkStatus } from "./domain.ts";
import {
  carryRecapLinks,
  rebaseRecapLinks,
  recapLinkSentences,
  type MentionSentence,
  type RecapLink,
} from "./world-links.ts";

// A session's recap is linked to the world after the world update for that
// session has settled, so the pages it introduced exist and the world as of the
// session is final.

const currentHash = sql<string>`md5(${sessions.recapSections}::text)`;

// Whether the recap of the session in the outer query still has to be linked:
// a query of sessions joined to world_updates and left joined to
// world_recap_link_runs.
export function needsRecapLinksSql(): SQL {
  return and(
    isNotNull(sessions.recapSections),
    inArray(worldUpdates.status, ["done", "skipped", "failed"]),
    or(
      sql`${worldRecapLinkRuns.sessionId} is null`,
      sql`${worldRecapLinkRuns.recapHash} <> ${currentHash}`,
      eq(worldRecapLinkRuns.status, "rebased"),
    ),
  )!;
}

export type RecapLinkStep =
  | {
      kind: "next";
      sessionId: string;
      recapSections: RecapSections;
      // Which version of the recap is being linked.
      recapHash: string;
    }
  // Only recaps that wait for the DM's billing are left.
  | { kind: "billing"; sessionId: string }
  | { kind: "finished" };

// The oldest session whose recap has no links for its current text, or only
// links rebased from an older text. A recap that failed to link is not
// retried until it changes or is cleared. Recaps whose links need billing the
// DM doesn't have are passed over, so none of them hides one that may be
// linked. With only those left, it names the one billing would let through
// first (a first linking needs no more than a later one), so the chain can
// wait at it for them all.
export async function nextRecapLinkStep(campaignId: string): Promise<RecapLinkStep> {
  const allowed = mayRunAiSql("sessions", "links");
  const [row] = await db
    .select({
      sessionId: sessions.id,
      recapSections: sessions.recapSections,
      recapHash: currentHash,
      allowed,
    })
    .from(sessions)
    .innerJoin(worldUpdates, eq(worldUpdates.sessionId, sessions.id))
    .leftJoin(worldRecapLinkRuns, eq(worldRecapLinkRuns.sessionId, sessions.id))
    .where(and(eq(sessions.campaignId, campaignId), needsRecapLinksSql()))
    .orderBy(
      sql`case when ${allowed} then 0 when ${firstTimeSql("sessions", "links")} then 1 else 2 end`,
      asc(sessions.startedAt),
    )
    .limit(1);
  if (!row?.recapSections) return { kind: "finished" };
  if (!row.allowed) return { kind: "billing", sessionId: row.sessionId };
  return {
    kind: "next",
    sessionId: row.sessionId,
    recapSections: row.recapSections.sections,
    recapHash: row.recapHash,
  };
}

export interface StoredRecapLink extends RecapLink {
  pageId: string;
}

// Replaces a session's links. When the recap changed while it was being
// linked, the links are moved onto the text it has now: exactly, when the
// campaign's spelling fixes turn the text that was linked into the text it
// has (a correction landed meanwhile), and otherwise by keeping the links
// that still hold, marked rebased so the next step links the new text. Either
// way the new text keeps any links of its own (a correction carries them
// over), and links to pages that no longer exist are dropped. Returns what it
// did.
export async function recordRecapLinks(
  campaignId: string,
  sessionId: string,
  recapHash: string,
  sections: RecapSections,
  links: StoredRecapLink[],
): Promise<"linked" | "carried" | "rebased" | "kept"> {
  return db.transaction(async (tx) => {
    const [session] = await tx
      .select({
        hash: currentHash,
        recapSections: sessions.recapSections,
        runHash: worldRecapLinkRuns.recapHash,
      })
      .from(sessions)
      .leftJoin(worldRecapLinkRuns, eq(worldRecapLinkRuns.sessionId, sessions.id))
      .where(eq(sessions.id, sessionId))
      .for("update", { of: sessions });
    if (!session?.recapSections) return "kept";
    if (session.hash === recapHash) {
      await replaceRecapLinks(tx, [{ sessionId, sections, links }]);
      await upsertRun(tx, { sessionId, campaignId, recapHash, status: "done", error: null });
      return "linked";
    }
    if (session.runHash === session.hash) return "kept";

    const now = session.recapSections.sections;
    const fixes = await listSpellingFixes(campaignId, tx);
    const carried = carryRecapLinks(
      sections,
      now,
      links,
      (text) => correctSpellings(text, fixes).text,
    );
    const candidates = carried ?? rebaseRecapLinks(sections, now, links);
    const pageIds = [...new Set(candidates.map((link) => link.pageId))];
    const pages = pageIds.length
      ? await tx
          .select({ id: worldPages.id })
          .from(worldPages)
          .where(and(eq(worldPages.campaignId, campaignId), inArray(worldPages.id, pageIds)))
      : [];
    const existing = new Set(pages.map((page) => page.id));
    const kept = candidates.filter((link) => existing.has(link.pageId));
    await replaceRecapLinks(tx, [{ sessionId, sections: now, links: kept }]);
    await upsertRun(tx, {
      sessionId,
      campaignId,
      recapHash: session.hash,
      status: carried ? "done" : "rebased",
      error: null,
    });
    return carried ? "carried" : "rebased";
  });
}

// Replaces the links of each session with one delete and one insert.
async function replaceRecapLinks(
  tx: Pick<typeof db, "insert" | "delete">,
  recaps: {
    sessionId: string;
    sections: RecapSections;
    links: (StoredRecapLink & { id?: string })[];
  }[],
): Promise<void> {
  if (!recaps.length) return;
  await tx.delete(worldRecapLinks).where(
    inArray(
      worldRecapLinks.sessionId,
      recaps.map((recap) => recap.sessionId),
    ),
  );
  const rows = recaps.flatMap(({ sessionId, sections, links }) => {
    const sentences = recapLinkSentences(sections, links);
    return links.map((link, position) => ({
      ...(link.id ? { id: link.id } : {}),
      sessionId,
      pageId: link.pageId,
      field: link.field,
      phrase: link.phrase,
      occurrence: link.occurrence,
      position,
      sentence: sentences[position],
    }));
  });
  if (rows.length) await tx.insert(worldRecapLinks).values(rows);
}

// Records that a recap failed to link, only while it still reads as it did:
// a failure for an older text must not hide the links of the current one.
export async function recordRecapLinkFailure(
  campaignId: string,
  sessionId: string,
  recapHash: string,
  message: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [session] = await tx
      .select({ hash: currentHash })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .for("update");
    if (session?.hash !== recapHash) return;
    await upsertRun(tx, { sessionId, campaignId, recapHash, status: "failed", error: message });
  });
}

// A session's links and the run they belong to, as a spelling fix found them,
// so undo can put them back.
export interface RecapLinkSnapshot {
  sessionId: string;
  recapHash: string;
  status: RecapLinkStatus;
  links: {
    id: string;
    pageId: string;
    field: string;
    phrase: string;
    occurrence: number;
    position: number;
    sentence: MentionSentence | null;
  }[];
}

type LinkQueryable = typeof db | DatabaseTransaction;

// The links of each session that match its recap as it reads now, as the
// readers show them (left out when it was never linked).
export async function currentRecapLinks(
  tx: LinkQueryable,
  sessionIds: string[],
): Promise<Map<string, RecapLinkSnapshot>> {
  if (!sessionIds.length) return new Map();
  const rows = await tx
    .select({
      sessionId: sessions.id,
      recapHash: worldRecapLinkRuns.recapHash,
      status: worldRecapLinkRuns.status,
      id: worldRecapLinks.id,
      pageId: worldRecapLinks.pageId,
      field: worldRecapLinks.field,
      phrase: worldRecapLinks.phrase,
      occurrence: worldRecapLinks.occurrence,
      position: worldRecapLinks.position,
      sentence: worldRecapLinks.sentence,
    })
    .from(sessions)
    .innerJoin(worldRecapLinkRuns, eq(worldRecapLinkRuns.sessionId, sessions.id))
    .leftJoin(worldRecapLinks, eq(worldRecapLinks.sessionId, sessions.id))
    .where(and(inArray(sessions.id, sessionIds), eq(worldRecapLinkRuns.recapHash, currentHash)))
    .orderBy(asc(worldRecapLinks.position));
  const snapshots = new Map<string, RecapLinkSnapshot>();
  for (const { sessionId, recapHash, status, ...link } of rows) {
    const snapshot = snapshots.get(sessionId) ?? { sessionId, recapHash, status, links: [] };
    snapshots.set(sessionId, snapshot);
    if (link.id !== null) snapshot.links.push(link as RecapLinkSnapshot["links"][number]);
  }
  return snapshots;
}

// Moves the links of recaps a spelling fix rewrote onto the text it wrote,
// without the linking model: each phrase is spelled the new way and keeps its
// page and its id. A recap whose text changed in any other way is left for
// the model. Returns the links as they were, for undo.
export async function carryRecapLinksOver(
  tx: LinkQueryable,
  campaignId: string,
  recaps: {
    links: RecapLinkSnapshot;
    before: RecapSections;
    after: RecapSections;
    writtenHash: string;
  }[],
  correct: (text: string) => string,
): Promise<RecapLinkSnapshot[]> {
  const carried: RecapLinkSnapshot[] = [];
  const replaced: Parameters<typeof replaceRecapLinks>[1] = [];
  const runs: (typeof worldRecapLinkRuns.$inferInsert)[] = [];
  for (const recap of recaps) {
    const links = carryRecapLinks(
      recap.before,
      recap.after,
      // Sentences mark every mention of the same page, so the page stands in
      // for the slug.
      recap.links.links.map((link) => ({ ...link, slug: link.pageId })),
      correct,
    );
    if (!links) continue;
    replaced.push({ sessionId: recap.links.sessionId, sections: recap.after, links });
    carried.push(recap.links);
    runs.push({
      sessionId: recap.links.sessionId,
      campaignId,
      recapHash: recap.writtenHash,
      // Links shown under a failed run are kept, and the model gets another
      // go at the corrected text.
      status: recap.links.status === "failed" ? "rebased" : recap.links.status,
      error: null,
    });
  }
  await replaceRecapLinks(tx, replaced);
  if (runs.length) {
    await tx
      .insert(worldRecapLinkRuns)
      .values(runs)
      .onConflictDoUpdate({
        target: worldRecapLinkRuns.sessionId,
        set: {
          recapHash: sql`excluded.recap_hash`,
          status: sql`excluded.status`,
          error: null,
          updatedAt: new Date(),
        },
      });
  }
  return carried;
}

// Puts back links a spelling fix carried over, once undo has put back the
// recap they were found on. `pageIds` gives the page a link was on before the
// same edit merged it away; links to a page that no longer exists stay out.
export async function restoreRecapLinks(
  tx: LinkQueryable,
  snapshots: RecapLinkSnapshot[],
  pageIds: Map<string, string>,
): Promise<void> {
  if (!snapshots.length) return;
  const links = snapshots.flatMap((snapshot) =>
    snapshot.links.map((link) => ({
      ...link,
      sessionId: snapshot.sessionId,
      pageId: pageIds.get(link.id) ?? link.pageId,
    })),
  );
  const wanted = [...new Set(links.map((link) => link.pageId))];
  const existing = wanted.length
    ? new Set(
        (
          await tx
            .select({ id: worldPages.id })
            .from(worldPages)
            .where(inArray(worldPages.id, wanted))
        ).map((page) => page.id),
      )
    : new Set<string>();
  await tx.delete(worldRecapLinks).where(
    inArray(
      worldRecapLinks.sessionId,
      snapshots.map((snapshot) => snapshot.sessionId),
    ),
  );
  const kept = links.filter((link) => existing.has(link.pageId));
  if (kept.length) await tx.insert(worldRecapLinks).values(kept);
  const values = sql.join(
    snapshots.map(
      (snapshot) => sql`(${snapshot.sessionId}, ${snapshot.recapHash}, ${snapshot.status})`,
    ),
    sql`, `,
  );
  await tx.execute(sql`
    update ${worldRecapLinkRuns} as r
    set recap_hash = v.recap_hash, status = v.status, error = null, updated_at = now()
    from (values ${values}) as v(session_id, recap_hash, status)
    where r.session_id = v.session_id`);
}

async function upsertRun(
  queryable: Pick<typeof db, "insert">,
  values: typeof worldRecapLinkRuns.$inferInsert,
): Promise<void> {
  await queryable
    .insert(worldRecapLinkRuns)
    .values(values)
    .onConflictDoUpdate({
      target: worldRecapLinkRuns.sessionId,
      set: {
        recapHash: values.recapHash,
        status: values.status,
        error: values.error,
        updatedAt: new Date(),
      },
    });
}

// Forgets every recap link run of the campaigns, so the next linking chain
// links each recap again from scratch.
export async function clearRecapLinkRuns(campaignIds: string[]): Promise<void> {
  if (!campaignIds.length) return;
  await db.delete(worldRecapLinkRuns).where(inArray(worldRecapLinkRuns.campaignId, campaignIds));
}

// A session's links, only while they match its recap as it reads now. A recap
// that has not been linked shows no links rather than guessed ones.
export async function getSessionRecapLinks(sessionId: string): Promise<RecapLink[]> {
  const rows = await db
    .select({
      field: worldRecapLinks.field,
      phrase: worldRecapLinks.phrase,
      occurrence: worldRecapLinks.occurrence,
      slug: worldPages.slug,
    })
    .from(worldRecapLinks)
    .innerJoin(worldPages, eq(worldRecapLinks.pageId, worldPages.id))
    .innerJoin(sessions, eq(worldRecapLinks.sessionId, sessions.id))
    .innerJoin(worldRecapLinkRuns, eq(worldRecapLinkRuns.sessionId, sessions.id))
    .where(
      and(eq(worldRecapLinks.sessionId, sessionId), eq(worldRecapLinkRuns.recapHash, currentHash)),
    )
    .orderBy(asc(worldRecapLinks.position));
  return rows;
}

// The newest session whose recap mentions each page, by page id; with a
// session, only sessions before it. Only mentions "Mentioned in" lists count,
// so a quest carried forward untouched as "Still open" has not come up, nor
// has one in a recap that a voice was left out of since.
export async function lastMentioned(
  campaignId: string,
  beforeSessionId?: string,
): Promise<Map<string, string>> {
  const rows = await db
    .selectDistinctOn([worldRecapLinks.pageId], {
      pageId: worldRecapLinks.pageId,
      sessionId: worldRecapLinks.sessionId,
    })
    .from(worldRecapLinks)
    .innerJoin(sessions, eq(worldRecapLinks.sessionId, sessions.id))
    .innerJoin(worldRecapLinkRuns, eq(worldRecapLinkRuns.sessionId, sessions.id))
    .where(
      and(
        eq(sessions.campaignId, campaignId),
        isNotNull(worldRecapLinks.sentence),
        eq(worldRecapLinkRuns.recapHash, currentHash),
        sql`not ${notesHoldLeftOutSql()}`,
        beforeSessionId
          ? sql`${sessions.startedAt} < (select bound.started_at from ${sessions} bound where bound.id = ${beforeSessionId})`
          : undefined,
      ),
    )
    .orderBy(worldRecapLinks.pageId, desc(sessions.startedAt));
  return new Map(rows.map((row) => [row.pageId, row.sessionId]));
}
