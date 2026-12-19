import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { utcClockTimestamp } from "./clock.ts";
import {
  sessions,
  worldCorrections,
  worldEditProposals,
  worldEdits,
  worldPageAvatars,
  worldPageMoments,
  worldPageRedirects,
  worldPageRevisions,
  worldPages,
  worldRecapLinks,
  worldUpdates,
} from "./schema.ts";
import { enqueueRecapLinks } from "./jobs.ts";
import { renderRecapMarkdown, type SessionRecap } from "./session-notes.ts";
import {
  carryRecapLinksOver,
  currentRecapLinks,
  restoreRecapLinks,
  type RecapLinkSnapshot,
} from "./recap-link-store.ts";
import { correctSpellings } from "./spelling.ts";
import { nameKey } from "./world-links.ts";
import {
  bindWorldEditSessions,
  planWorldEdit,
  previewWorldEdit,
  type EditLink,
  type EditMoment,
  type EditPage,
  type EditWorld,
  type WorldEdit,
  type WorldEditPreview,
  finalMergeTarget,
  worldEditPageRecords,
  worldEditProposalRefusal,
  WORLD_EDIT_PROPOSAL_TTL_SECONDS,
} from "./world-edits.ts";
import type { WorldMoment, WorldPageContent, WorldPageKind } from "./world.ts";
import { getWorldSummary, lockWorld, worldRedirects, worldVersion } from "./world-store.ts";

type Queryable = typeof db | DatabaseTransaction;

// A refusal the person can act on, shown as it is.
export class WorldEditError extends Error {
  readonly status: 404 | 409;
  constructor(message: string, status: 404 | 409 = 409) {
    super(message);
    this.status = status;
  }
}

type PageRow = typeof worldPages.$inferSelect;

// Every row an edit touched, as it was before, so it can be put back.
export interface WorldEditSnapshot {
  pages: PageRow[];
  revisions: { id: string; pageId: string; sessionId: string; content: WorldPageContent }[];
  moments: { pageId: string; sessionId: string; position: number; moment: WorldMoment }[];
  avatars: { id: string; pageId: string }[];
  links: { revisionId: string; related: string[] }[];
  // Recap links a merge moved to the page it kept. Missing from edits saved
  // before recaps were linked by the model.
  recapLinks?: { id: string; pageId: string }[];
  // Redirects a merge pointed somewhere new, with the page each led to
  // before, and the ones it added. Missing from edits saved before redirects.
  redirects?: { id: string; pageId: string }[];
  createdRedirectIds?: string[];
  // Pages a rename moved to a new slug, and the redirects to the same page it
  // removed because the page took that slug back. Undo puts the old slug back
  // and leaves the new one redirecting there, since links to it may exist by
  // then (a session deletion's rollback doesn't). Missing from edits saved
  // before renames moved pages.
  slugs?: { pageId: string; from: string; to: string }[];
  removedRedirects?: { id: string; slug: string; pageId: string }[];
  // Recaps the edit fixed, as they were, and the md5 of what it wrote, so undo
  // can tell when a recap was regenerated since. Missing from edits saved
  // before recaps could be fixed.
  recaps?: {
    sessionId: string;
    recapSections: SessionRecap;
    recap: string | null;
    // The title as it was, when a spelling fix could change it. Missing from
    // edits saved before spelling fixes.
    title?: string | null;
    writtenHash: string;
  }[];
  // Recap links a spelling fix carried over to the recap it wrote, as they
  // were, so undo puts them back with the recap. Missing from edits saved
  // before links were carried over.
  carriedRecapLinks?: RecapLinkSnapshot[];
  createdPageIds: string[];
  // The campaign's newest applied world update time (worldVersion) when the
  // edit was applied, read from the same column it is compared with so clocks
  // never mix.
  worldUpdatedAt: string | null;
}

// The newest time a world update was applied; see worldVersion.
function latestWorldUpdate(tx: Queryable, campaignId: string): Promise<string | null> {
  return worldVersion(tx, campaignId);
}

// An ILIKE pattern that finds every text a spelling fix could match, and
// some it won't: whole words, case and apostrophes are checked when the edit
// is planned. Any apostrophe matches any character, so a fix written with a
// straight one finds text written with a curly one.
export function spellingLike(wrong: string): string {
  const words = wrong
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[\\%_]/g, "\\$&").replace(/['\u2018\u2019\u02BC]/gu, "_"));
  return `%${words.join("%")}%`;
}

// True when the column's text matches any pattern. Bracketed, so it stays one
// condition inside and().
function anyLike(column: SQLWrapper, patterns: string[]) {
  return sql`(${sql.join(
    patterns.map((pattern) => sql`${column}::text ilike ${pattern}`),
    sql` or `,
  )})`;
}

// The newest time on any of the campaign's world update rows, pending ones
// included: what edits saved before worldVersion recorded as worldUpdatedAt.
// If it still matches, no update has written since such an edit either.
async function latestWorldUpdateRow(tx: Queryable, campaignId: string): Promise<string | null> {
  const [row] = await tx
    .select({ at: sql<string | null>`max(${worldUpdates.updatedAt})::text` })
    .from(worldUpdates)
    .where(eq(worldUpdates.campaignId, campaignId));
  return row?.at ?? null;
}

// The pages an edit names, with their whole history, and the other revisions
// that link to a page a merge removes. A spelling fix also loads every page
// and page moment that might have the old spelling, every recap, the older
// block recaps whose text or title mentions it, and every page's name.
async function loadEditWorld(
  campaignId: string,
  edit: WorldEdit,
  queryable: Queryable,
): Promise<{ world: EditWorld; rows: PageRow[] }> {
  const spelling = edit.changes.flatMap((change) =>
    change.op === "correctSpelling" && change.wrong.trim() ? [spellingLike(change.wrong)] : [],
  );
  const [summary, order, redirects, spellingPages] = await Promise.all([
    getWorldSummary(campaignId, {}, queryable),
    queryable
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.campaignId, campaignId))
      .orderBy(asc(sessions.startedAt)),
    worldRedirects(campaignId, queryable),
    spelling.length
      ? queryable
          .select({ id: worldPages.id })
          .from(worldPages)
          .where(
            and(
              eq(worldPages.campaignId, campaignId),
              or(
                sql`exists (select 1 from ${worldPageRevisions} r where r.page_id = ${worldPages.id} and ${anyLike(sql`r.content`, spelling)})`,
                sql`exists (select 1 from ${worldPageMoments} m where m.page_id = ${worldPages.id} and ${anyLike(sql`m.moment`, spelling)})`,
              ),
            ),
          )
      : [],
  ]);
  const resolve = (ref: string) => {
    const bySlug = summary.find((page) => page.slug === ref);
    if (bySlug) return bySlug;
    const key = nameKey(ref);
    return summary.find((page) =>
      [page.content.name, ...page.content.aliases].some((name) => nameKey(name) === key),
    );
  };
  const refs = edit.changes.flatMap((change) =>
    change.op === "merge" ? [change.page, change.into] : "page" in change ? [change.page] : [],
  );
  const changesRecaps =
    spelling.length > 0 ||
    edit.changes.some((change) => change.op === "editRecap" || change.op === "replaceInRecaps");
  const ids = [
    ...new Set([
      ...refs.map(resolve).flatMap((page) => (page ? [page.id] : [])),
      ...spellingPages.map((page) => page.id),
    ]),
  ];
  const removing = edit.changes.flatMap((change) =>
    change.op === "merge" ? [resolve(change.page)?.slug].filter((s) => s !== undefined) : [],
  );

  const [rows, revisions, links, recaps, moments, oldRecaps] = await Promise.all([
    ids.length ? queryable.select().from(worldPages).where(inArray(worldPages.id, ids)) : [],
    ids.length
      ? queryable
          .select({
            pageId: worldPageRevisions.pageId,
            sessionId: worldPageRevisions.sessionId,
            content: worldPageRevisions.content,
          })
          .from(worldPageRevisions)
          .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
          .where(inArray(worldPageRevisions.pageId, ids))
          .orderBy(asc(sessions.startedAt))
      : [],
    removing.length
      ? queryable
          .select({
            revisionId: worldPageRevisions.id,
            pageSlug: worldPages.slug,
            pageName: sql<string>`${worldPageRevisions.content}->>'name'`,
            related: sql<string[]>`${worldPageRevisions.content}->'related'`,
          })
          .from(worldPageRevisions)
          .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
          .where(
            and(
              eq(worldPages.campaignId, campaignId),
              ids.length ? notInArray(worldPages.id, ids) : undefined,
              sql`${worldPageRevisions.content}->'related' ?| array[${sql.join(
                removing.map((slug) => sql`${slug}`),
                sql`, `,
              )}]::text[]`,
            ),
          )
      : ([] as EditLink[]),
    changesRecaps
      ? queryable
          .select({ sessionId: sessions.id, recap: sessions.recapSections, title: sessions.title })
          .from(sessions)
          .where(and(eq(sessions.campaignId, campaignId), isNotNull(sessions.recapSections)))
          .orderBy(asc(sessions.startedAt))
      : [],
    spelling.length && spellingPages.length
      ? queryable
          .select({
            pageId: worldPageMoments.pageId,
            sessionId: worldPageMoments.sessionId,
            position: worldPageMoments.position,
            moment: worldPageMoments.moment,
          })
          .from(worldPageMoments)
          .where(
            and(
              inArray(
                worldPageMoments.pageId,
                spellingPages.map((page) => page.id),
              ),
              anyLike(worldPageMoments.moment, spelling),
            ),
          )
      : ([] as EditMoment[]),
    spelling.length
      ? queryable
          .select({ sessionId: sessions.id, recap: sessions.recap, title: sessions.title })
          .from(sessions)
          .where(
            and(
              eq(sessions.campaignId, campaignId),
              isNull(sessions.recapSections),
              or(anyLike(sessions.recap, spelling), anyLike(sessions.title, spelling)),
            ),
          )
      : [],
  ]);

  const pages: EditPage[] = rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    kind: row.kind,
    createdInSessionId: row.createdInSessionId,
    revisions: revisions
      .filter((revision) => revision.pageId === row.id)
      .map((revision) => ({ sessionId: revision.sessionId, content: revision.content })),
    removed: false,
    mergedInto: null,
  }));
  return {
    world: {
      pages: pages.filter((page) => page.revisions.length > 0),
      slugs: new Set([
        ...summary.map((page) => page.slug),
        ...redirects.map((redirect) => redirect.slug),
      ]),
      redirects,
      sessionOrder: order.map((row) => row.id),
      links,
      recaps: recaps.flatMap((row) =>
        row.recap
          ? [
              {
                sessionId: row.sessionId,
                sections: row.recap.sections,
                ...(spelling.length ? { title: row.title } : {}),
              },
            ]
          : [],
      ),
      moments,
      oldRecaps,
      ...(spelling.length
        ? { names: summary.map((page) => ({ slug: page.slug, name: page.content.name })) }
        : {}),
    },
    rows,
  };
}

// Sets the related list of many revisions in one statement.
async function setRelated(
  tx: DatabaseTransaction,
  entries: { revisionId: string; related: string[] }[],
): Promise<void> {
  if (!entries.length) return;
  const values = sql.join(
    entries.map(
      (entry) => sql`(${entry.revisionId}::uuid, ${JSON.stringify(entry.related)}::jsonb)`,
    ),
    sql`, `,
  );
  await tx.execute(sql`
    update ${worldPageRevisions} as r
    set content = jsonb_set(r.content, '{related}', v.related)
    from (values ${values}) as v(id, related)
    where r.id = v.id`);
}

// What applying the edit would change, without writing anything.
export async function previewCampaignWorldEdit(
  campaignId: string,
  edit: WorldEdit,
): Promise<WorldEditPreview> {
  const { world } = await loadEditWorld(campaignId, edit, db);
  return previewWorldEdit(world, edit, planWorldEdit(world, edit.changes));
}

// Past the TTL a proposal can no longer be applied, by the database's clock,
// the same one that stamped it.
const worldEditProposalExpired = sql<boolean>`${worldEditProposals.createdAt} <= now() - make_interval(secs => ${WORLD_EDIT_PROPOSAL_TTL_SECONDS})`;

// Deletes every unapplied proposal past the TTL, since it can never be
// applied. An applied one is kept, one row per applied edit like world_edits,
// so a restored Ask Libby conversation shows its card as applied (with undo)
// rather than as expired. Run whenever a proposal is made, so the table holds
// about a day of open proposals and the scan stays small.
export function purgeExpiredWorldEditProposals(q: Queryable) {
  return q
    .delete(worldEditProposals)
    .where(and(isNull(worldEditProposals.appliedAt), worldEditProposalExpired));
}

// Cancels a proposal the person dismissed, so it can no longer be applied from
// another tab or a restored conversation. An applied proposal is left alone.
export async function cancelWorldEditProposal(
  campaignId: string,
  userId: string,
  proposalId: string,
): Promise<void> {
  await db
    .delete(worldEditProposals)
    .where(
      and(
        eq(worldEditProposals.id, proposalId),
        eq(worldEditProposals.campaignId, campaignId),
        eq(worldEditProposals.userId, userId),
        isNull(worldEditProposals.appliedAt),
      ),
    );
}

// Previews a change set Libby proposed and, when it fits the world, holds it
// for the person it was proposed to. Applying it later sends only the id back,
// so nothing the browser sends can become an edit or a standing correction.
export async function proposeWorldEdit(
  campaignId: string,
  userId: string,
  edit: WorldEdit,
): Promise<{ proposalId: string | null; preview: WorldEditPreview }> {
  const { world } = await loadEditWorld(campaignId, edit, db);
  const preview = previewWorldEdit(world, edit, planWorldEdit(world, edit.changes));
  if (preview.errors.length) return { proposalId: null, preview };
  await purgeExpiredWorldEditProposals(db);
  const [held] = await db
    .insert(worldEditProposals)
    .values({ campaignId, userId, edit: bindWorldEditSessions(world, edit) })
    .returning({ id: worldEditProposals.id });
  return { proposalId: held.id, preview };
}

// Applies a held proposal, exactly as it was proposed, once, and only for the
// person it was proposed to in the campaign it was proposed in.
export async function applyWorldEditProposal(
  campaignId: string,
  userId: string,
  proposalId: string,
): Promise<{ editId: string; preview: WorldEditPreview }> {
  const applied = await db.transaction(async (tx) => {
    // Scoped to the campaign and the person it was proposed to, so nobody can
    // load or lock someone else's proposal.
    const [proposal] = await tx
      .select({
        campaignId: worldEditProposals.campaignId,
        userId: worldEditProposals.userId,
        edit: worldEditProposals.edit,
        applied: sql<boolean>`${worldEditProposals.appliedAt} is not null`,
        expired: worldEditProposalExpired,
      })
      .from(worldEditProposals)
      .where(
        and(
          eq(worldEditProposals.id, proposalId),
          eq(worldEditProposals.campaignId, campaignId),
          eq(worldEditProposals.userId, userId),
        ),
      )
      .for("update");
    const refusal = worldEditProposalRefusal(proposal, { campaignId, userId });
    if (refusal) throw new WorldEditError(refusal.message, refusal.status);
    const result = await applyWorldEditIn(tx, campaignId, userId, proposal!.edit);
    await tx
      .update(worldEditProposals)
      .set({ appliedEditId: result.editId, appliedAt: sql`now()` })
      .where(eq(worldEditProposals.id, proposalId));
    return result;
  });
  if (applied.preview.recaps.length) await relinkRecaps(campaignId);
  return applied;
}

async function applyWorldEditIn(
  tx: DatabaseTransaction,
  campaignId: string,
  userId: string,
  edit: WorldEdit,
): Promise<{ editId: string; preview: WorldEditPreview }> {
  await lockWorld(tx, campaignId);
  const { world, rows } = await loadEditWorld(campaignId, edit, tx);
  const planned = planWorldEdit(world, edit.changes);
  const preview = previewWorldEdit(world, edit, planned);
  if (planned.errors.length) throw new WorldEditError(planned.errors.join(" "));

  const existingIds = rows.map((row) => row.id);
  const [revisions, moments, avatars] = existingIds.length
    ? await Promise.all([
        tx
          .select({
            id: worldPageRevisions.id,
            pageId: worldPageRevisions.pageId,
            sessionId: worldPageRevisions.sessionId,
            content: worldPageRevisions.content,
          })
          .from(worldPageRevisions)
          .where(inArray(worldPageRevisions.pageId, existingIds)),
        tx.select().from(worldPageMoments).where(inArray(worldPageMoments.pageId, existingIds)),
        tx
          .select({ id: worldPageAvatars.id, pageId: worldPageAvatars.pageId })
          .from(worldPageAvatars)
          .where(inArray(worldPageAvatars.pageId, existingIds)),
      ])
    : [[], [], []];

  const ids = new Map(rows.map((row) => [row.slug, row.id]));
  const created = planned.pages.filter((page) => page.id === null);
  if (created.length) {
    const inserted = await tx
      .insert(worldPages)
      .values(
        created.map((page) => ({
          campaignId,
          slug: page.slug,
          kind: page.kind,
          createdInSessionId: page.createdInSessionId,
        })),
      )
      .returning({ id: worldPages.id, slug: worldPages.slug });
    for (const row of inserted) ids.set(row.slug, row.id);
  }

  const kept = planned.pages.filter((page) => !page.removed);
  const keptIds = kept.map((page) => ids.get(page.slug)!);
  const updated = kept.filter((page) => page.id !== null);
  if (updated.length) {
    const values = sql.join(
      updated.map((page) => sql`(${page.id}::uuid, ${page.kind}, ${page.createdInSessionId})`),
      sql`, `,
    );
    await tx.execute(sql`
      update ${worldPages} as p
      set kind = v.kind, created_in_session_id = v.created_in, updated_at = now()
      from (values ${values}) as v(id, kind, created_in)
      where p.id = v.id`);
  }
  // An edit that only fixes recaps touches no page.
  if (kept.length) {
    await tx.delete(worldPageRevisions).where(inArray(worldPageRevisions.pageId, keptIds));
    await tx.insert(worldPageRevisions).values(
      kept.flatMap((page) =>
        page.revisions.map((revision) => ({
          pageId: ids.get(page.slug)!,
          sessionId: revision.sessionId,
          content: revision.content,
        })),
      ),
    );
  }

  // Before any merge moves the moments to the page it keeps.
  if (planned.moments.length) {
    const values = sql.join(
      planned.moments.map(
        (entry) =>
          sql`(${entry.pageId}::uuid, ${entry.sessionId}, ${entry.position}::int, ${JSON.stringify(entry.moment)}::jsonb)`,
      ),
      sql`, `,
    );
    await tx.execute(sql`
      update ${worldPageMoments} as m set moment = v.moment
      from (values ${values}) as v(page_id, session_id, position, moment)
      where m.page_id = v.page_id and m.session_id = v.session_id and m.position = v.position`);
  }

  const recapLinks: { id: string; pageId: string }[] = [];
  const redirects: { id: string; pageId: string }[] = [];
  const createdRedirectIds: string[] = [];
  for (const page of planned.pages.filter((p) => p.removed && p.id !== null)) {
    // A page merged into one the same edit merges on goes straight to the
    // page kept, since the one in between is deleted.
    const into = finalMergeTarget(planned.pages, page);
    if (!into) throw new Error(`Merged page ${page.slug} has no page left to merge into`);
    const intoId = ids.get(into.slug)!;
    const fromId = page.id!;
    const row = rows.find((r) => r.id === fromId)!;
    const intoRow = rows.find((r) => r.id === intoId);
    await tx.execute(sql`
      insert into ${worldPageMoments} (page_id, session_id, position, moment)
      select ${intoId}, session_id, position, moment from ${worldPageMoments} where page_id = ${fromId}
      on conflict do nothing`);
    await tx.delete(worldPageMoments).where(eq(worldPageMoments.pageId, fromId));
    const moved = await tx
      .update(worldRecapLinks)
      .set({ pageId: intoId })
      .where(eq(worldRecapLinks.pageId, fromId))
      .returning({ id: worldRecapLinks.id });
    recapLinks.push(...moved.map((link) => ({ id: link.id, pageId: fromId })));
    await tx
      .update(worldPageAvatars)
      .set({ pageId: intoId })
      .where(eq(worldPageAvatars.pageId, fromId));
    if (row.avatarId && !intoRow?.avatarId) {
      await tx.update(worldPages).set({ avatarId: row.avatarId }).where(eq(worldPages.id, intoId));
    }
    // The merged page's slug, and any slugs that already led to it, now
    // lead to the page that kept its facts.
    const leading = await tx
      .select({ id: worldPageRedirects.id, pageId: worldPageRedirects.pageId })
      .from(worldPageRedirects)
      .where(
        and(
          eq(worldPageRedirects.campaignId, campaignId),
          or(eq(worldPageRedirects.pageId, fromId), eq(worldPageRedirects.slug, row.slug)),
        ),
      );
    redirects.push(...leading);
    if (leading.length) {
      await tx
        .update(worldPageRedirects)
        .set({ pageId: intoId })
        .where(
          inArray(
            worldPageRedirects.id,
            leading.map((redirect) => redirect.id),
          ),
        );
    }
    const added = await tx
      .insert(worldPageRedirects)
      .values({ campaignId, slug: row.slug, pageId: intoId })
      .onConflictDoNothing()
      .returning({ id: worldPageRedirects.id });
    createdRedirectIds.push(...added.map((redirect) => redirect.id));
    await tx.delete(worldPageRevisions).where(eq(worldPageRevisions.pageId, fromId));
    await tx.delete(worldPages).where(eq(worldPages.id, fromId));
  }

  await setRelated(
    tx,
    [...planned.links].map(([revisionId, related]) => ({ revisionId, related })),
  );

  const moved = await moveRenamedPageSlugs(tx, campaignId, planned, {
    touchedPageIds: [...existingIds, ...created.map((page) => ids.get(page.slug)!)],
    relinked: new Set(planned.links.keys()),
    createdRedirectIds,
  });

  // A spelling fix rewrites recaps the same way every time, so their links
  // can follow it; read them before the text they match changes.
  // Locked first, so a linking run that commits meanwhile is either seen
  // here or waits for the edit, and never has its links overwritten by
  // links read before it.
  if (planned.recaps.length) {
    await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        inArray(
          sessions.id,
          planned.recaps.map((recap) => recap.sessionId),
        ),
      )
      .orderBy(asc(sessions.id))
      .for("update");
  }
  const linksBefore = planned.spelling.length
    ? await currentRecapLinks(
        tx,
        planned.recaps.map((recap) => recap.sessionId),
      )
    : new Map<string, RecapLinkSnapshot>();
  const toCarry: Parameters<typeof carryRecapLinksOver>[2] = [];
  const recapSnapshots: NonNullable<WorldEditSnapshot["recaps"]> = [];
  for (const fixed of planned.recaps) {
    const [before] = await tx
      .select({
        recapSections: sessions.recapSections,
        recap: sessions.recap,
        title: sessions.title,
      })
      .from(sessions)
      .where(eq(sessions.id, fixed.sessionId));
    if (!before?.recapSections) continue;
    const [written] = await tx
      .update(sessions)
      .set({
        recapSections: { ...before.recapSections, sections: fixed.sections },
        recap: renderRecapMarkdown(fixed.sections),
        ...(fixed.title !== undefined ? { title: fixed.title } : {}),
      })
      .where(eq(sessions.id, fixed.sessionId))
      .returning({ hash: sql<string>`md5(${sessions.recapSections}::text)` });
    recapSnapshots.push({
      sessionId: fixed.sessionId,
      recapSections: before.recapSections,
      recap: before.recap,
      ...(fixed.title !== undefined ? { title: before.title } : {}),
      writtenHash: written.hash,
    });
    const links = linksBefore.get(fixed.sessionId);
    if (links) {
      toCarry.push({
        links,
        before: before.recapSections.sections,
        after: fixed.sections,
        writtenHash: written.hash,
      });
    }
  }
  const fixes = planned.spelling.map(({ wrong, right }) => ({ wrong, right }));
  const carriedRecapLinks = await carryRecapLinksOver(
    tx,
    campaignId,
    toCarry,
    (text) => correctSpellings(text, fixes).text,
  );

  const snapshot: WorldEditSnapshot = {
    pages: rows,
    revisions,
    moments,
    avatars,
    recapLinks,
    redirects,
    // A page taking the slug of a page this edit merged into it removes the
    // redirect the merge just added, so undo has nothing of it to delete.
    createdRedirectIds: [
      ...createdRedirectIds.filter((id) => !moved.droppedCreatedIds.has(id)),
      ...moved.createdRedirectIds,
    ],
    ...(moved.slugs.length ? { slugs: moved.slugs, removedRedirects: moved.removedRedirects } : {}),
    recaps: recapSnapshots,
    carriedRecapLinks,
    links: [
      ...world.links
        .filter((link) => planned.links.has(link.revisionId))
        .map((link) => ({ revisionId: link.revisionId, related: link.related })),
      ...moved.links,
    ],
    createdPageIds: created.map((page) => ids.get(page.slug)!),
    worldUpdatedAt: await latestWorldUpdate(tx, campaignId),
  };
  const [saved] = await tx
    .insert(worldEdits)
    .values({
      campaignId,
      userId,
      summary: edit.summary,
      changes: edit.changes,
      snapshot,
      pages: worldEditPageRecords(planned, preview, ids),
      // When it was applied, after the world lock was taken, so a world update
      // the edit waited for never sorts after it in a page's history.
      createdAt: utcClockTimestamp(),
    })
    .returning({ id: worldEdits.id });
  if (preview.remember) {
    await tx.insert(worldCorrections).values({
      campaignId,
      editId: saved.id,
      note: preview.remember,
      createdByUserId: userId,
    });
  }
  return { editId: saved.id, preview };
}

// Moves each page the edit renamed to its new slug (see moveRenamedPages): the
// old slug redirects to the page, a redirect the page takes its slug back from
// goes, and every revision that links the old slug links the new one. The
// related lists it changes outside the pages the edit rewrites are returned
// as they were, for undo; relinked names those already kept by a merge.
async function moveRenamedPageSlugs(
  tx: DatabaseTransaction,
  campaignId: string,
  planned: { pages: EditPage[] },
  {
    touchedPageIds,
    relinked,
    createdRedirectIds,
  }: { touchedPageIds: string[]; relinked: Set<string>; createdRedirectIds: string[] },
): Promise<{
  // Redirects this edit had just added that the move removed again.
  droppedCreatedIds: Set<string>;
  slugs: NonNullable<WorldEditSnapshot["slugs"]>;
  removedRedirects: NonNullable<WorldEditSnapshot["removedRedirects"]>;
  createdRedirectIds: string[];
  links: { revisionId: string; related: string[] }[];
}> {
  const slugs = planned.pages.flatMap((page) =>
    page.id !== null && !page.removed && page.newSlug
      ? [{ pageId: page.id, from: page.slug, to: page.newSlug }]
      : [],
  );
  if (!slugs.length) {
    return {
      droppedCreatedIds: new Set(),
      slugs,
      removedRedirects: [],
      createdRedirectIds: [],
      links: [],
    };
  }

  const removed = await tx
    .delete(worldPageRedirects)
    .where(
      and(
        eq(worldPageRedirects.campaignId, campaignId),
        or(
          ...slugs.map((move) =>
            and(eq(worldPageRedirects.pageId, move.pageId), eq(worldPageRedirects.slug, move.to)),
          ),
        ),
      ),
    )
    .returning({
      id: worldPageRedirects.id,
      slug: worldPageRedirects.slug,
      pageId: worldPageRedirects.pageId,
    });
  const pageValues = sql.join(
    slugs.map((move) => sql`(${move.pageId}::uuid, ${move.to})`),
    sql`, `,
  );
  await tx.execute(sql`
    update ${worldPages} as p set slug = v.slug
    from (values ${pageValues}) as v(id, slug)
    where p.id = v.id`);
  const added = await tx
    .insert(worldPageRedirects)
    .values(slugs.map((move) => ({ campaignId, slug: move.from, pageId: move.pageId })))
    .onConflictDoNothing()
    .returning({ id: worldPageRedirects.id });

  const fromSlugs = sql`array[${sql.join(
    slugs.map((move) => sql`${move.from}`),
    sql`, `,
  )}]::text[]`;
  const linking = await tx
    .select({
      revisionId: worldPageRevisions.id,
      pageId: worldPageRevisions.pageId,
      related: sql<string[]>`${worldPageRevisions.content}->'related'`,
    })
    .from(worldPageRevisions)
    .innerJoin(worldPages, eq(worldPageRevisions.pageId, worldPages.id))
    .where(
      and(
        eq(worldPages.campaignId, campaignId),
        sql`${worldPageRevisions.content}->'related' ?| ${fromSlugs}`,
      ),
    );
  const renames = new Map(slugs.map((move) => [move.from, move.to]));
  await setRelated(
    tx,
    linking.map((link) => ({
      revisionId: link.revisionId,
      related: [...new Set(link.related.map((slug) => renames.get(slug) ?? slug))],
    })),
  );
  const touched = new Set(touchedPageIds);
  const createdNow = new Set(createdRedirectIds);
  return {
    droppedCreatedIds: new Set(
      removed.filter((redirect) => createdNow.has(redirect.id)).map((redirect) => redirect.id),
    ),
    slugs,
    // Only redirects that were there before the edit come back on undo.
    removedRedirects: removed.filter((redirect) => !createdNow.has(redirect.id)),
    createdRedirectIds: added.map((redirect) => redirect.id),
    links: linking
      .filter((link) => !touched.has(link.pageId) && !relinked.has(link.revisionId))
      .map((link) => ({ revisionId: link.revisionId, related: link.related })),
  };
}

// A fixed recap has new text, so its links to the world are worked out again.
// The fix stands either way; the links catch up on the next world update.
export async function relinkRecaps(campaignId: string): Promise<void> {
  try {
    await enqueueRecapLinks({ campaignId });
  } catch (error) {
    console.error(`[world-edit] could not queue recap links for ${campaignId}:`, error);
  }
}

// Puts back every row the edit touched. Refused once a world update or another
// edit has written since, because undoing would throw that work away.
export async function undoWorldEdit(
  campaignId: string,
  editId: string,
  userId: string,
): Promise<UndoneWorldEdit> {
  const { restoredRecaps, removedPages } = await db.transaction(async (tx) => {
    await lockWorld(tx, campaignId);
    const [edit] = await tx
      .select()
      .from(worldEdits)
      .where(and(eq(worldEdits.id, editId), eq(worldEdits.campaignId, campaignId)));
    if (!edit) throw new WorldEditError("That change no longer exists.");
    if (edit.undoneAt) throw new WorldEditError("That change was already undone.");

    const [worldUpdatedAt, worldUpdateRowAt, newerEdit] = await Promise.all([
      latestWorldUpdate(tx, campaignId),
      latestWorldUpdateRow(tx, campaignId),
      tx
        .select({ id: worldEdits.id })
        .from(worldEdits)
        .where(
          and(
            eq(worldEdits.campaignId, campaignId),
            // Compared in the database, since a JavaScript date drops the
            // column's microseconds and would count this edit as newer.
            sql`${worldEdits.createdAt} > (select e.created_at from world_edits e where e.id = ${editId})`,
            isNull(worldEdits.undoneAt),
          ),
        )
        .limit(1),
    ]);
    const undoable = worldEditUndoable({
      stamped: edit.snapshot.worldUpdatedAt,
      worldUpdatedAt,
      worldUpdateRowAt,
      newerEdit: newerEdit.length > 0,
    });
    if (!undoable) {
      throw new WorldEditError(
        "The world has changed since this was applied, so it can't be undone. Ask Libby for a new fix instead.",
      );
    }

    const removed = await pagesUndoRemoves(tx, edit.snapshot);
    return {
      restoredRecaps: await restoreWorldEditSnapshot(tx, edit, userId),
      removedPages: removed,
    };
  });
  if (restoredRecaps) await relinkRecaps(campaignId);
  return { removedPages };
}

// What an undo changed that a reader may be looking at: the pages the edit
// created, which undo deletes, each with the page it was split from when undo
// leaves that one standing, so a reader on a deleted page can go there.
export interface UndoneWorldEdit {
  removedPages: { slug: string; source: string | null }[];
}

// Only a split creates a page, and its new page lists the page it came from
// as related. Every page in the snapshot stands again once undo restores it.
async function pagesUndoRemoves(
  tx: Queryable,
  snapshot: WorldEditSnapshot,
): Promise<UndoneWorldEdit["removedPages"]> {
  if (!snapshot.createdPageIds.length) return [];
  const rows = await tx
    .select({
      slug: worldPages.slug,
      related: sql<string[] | null>`${worldPageRevisions.content}->'related'`,
    })
    .from(worldPages)
    .leftJoin(worldPageRevisions, eq(worldPageRevisions.pageId, worldPages.id))
    .where(inArray(worldPages.id, snapshot.createdPageIds));
  const standing = new Set(snapshot.pages.map((page) => page.slug));
  const removed = new Map<string, string | null>();
  for (const row of rows) {
    const source = (row.related ?? []).find((slug) => standing.has(slug)) ?? null;
    removed.set(row.slug, removed.get(row.slug) ?? source);
  }
  return [...removed].map(([slug, source]) => ({ slug, source }));
}

// Whether nothing has written to the world since an edit, so it can be undone:
// no world update since it was applied (stamped is the update time it saw,
// matched against either column, as older edits recorded the row's time), and
// no newer edit that still stands. The one rule for undo, whether from the
// Ask Libby card or a page's history.
export function worldEditUndoable(state: {
  stamped: string | null;
  worldUpdatedAt: string | null;
  worldUpdateRowAt: string | null;
  newerEdit: boolean;
}): boolean {
  return (
    !state.newerEdit &&
    (state.stamped === state.worldUpdatedAt || state.stamped === state.worldUpdateRowAt)
  );
}

// The campaign's one edit that can be undone right now, or null: only the
// newest edit that still stands can be, and only while no world update has
// written since. Page history offers Undo on it; undoWorldEdit checks again
// under the world lock, and also refuses when a recap it fixed was rewritten.
export async function getUndoableWorldEditId(campaignId: string): Promise<string | null> {
  const [[newest], worldUpdatedAt, worldUpdateRowAt] = await Promise.all([
    db
      .select({
        id: worldEdits.id,
        stamped: sql<string | null>`${worldEdits.snapshot}->>'worldUpdatedAt'`,
      })
      .from(worldEdits)
      .where(and(eq(worldEdits.campaignId, campaignId), isNull(worldEdits.undoneAt)))
      .orderBy(desc(worldEdits.createdAt))
      .limit(1),
    latestWorldUpdate(db, campaignId),
    latestWorldUpdateRow(db, campaignId),
  ]);
  if (!newest) return null;
  return worldEditUndoable({
    stamped: newest.stamped,
    worldUpdatedAt,
    worldUpdateRowAt,
    newerEdit: false,
  })
    ? newest.id
    : null;
}

// Marks an edit undone by the database's clock, like the edit itself and the
// world updates it is ordered against. Taken under the world lock, so the undo
// always follows its edit in a page's history.
export function markWorldEditUndone(tx: Queryable, editId: string, userId: string) {
  return tx
    .update(worldEdits)
    .set({ undoneAt: utcClockTimestamp(), undoneByUserId: userId })
    .where(eq(worldEdits.id, editId));
}

export interface RestoreOptions {
  // A session being deleted: its recap is not checked or put back.
  droppedSessionId?: string;
  // Leave a recap rewritten since the edit as it now reads, rather than
  // refusing: the rewrite already dropped the fix.
  keepRewrittenRecaps?: boolean;
  // Put renamed pages back at their old slugs without leaving the new ones
  // redirecting there, for a rollback that must leave the world exactly as
  // it was.
  dropMovedSlugs?: boolean;
}

// Puts back every row an edit touched, as its snapshot holds them, and marks
// the edit undone by userId. The caller holds the world lock and has checked
// that nothing newer depends on the edit. Refuses, writing nothing more, when a
// recap the edit fixed has been rewritten since (unless told to keep it).
// Returns whether it restored any recap, so the caller can have recaps linked
// again after commit.
export async function restoreWorldEditSnapshot(
  tx: DatabaseTransaction,
  edit: { id: string; snapshot: WorldEditSnapshot },
  userId: string,
  options: RestoreOptions = {},
): Promise<boolean> {
  const snapshot = edit.snapshot;
  const fixed = (snapshot.recaps ?? []).filter(
    (recap) => recap.sessionId !== options.droppedSessionId,
  );
  const current = fixed.length
    ? await tx
        .select({
          id: sessions.id,
          hash: sql<string | null>`md5(${sessions.recapSections}::text)`,
        })
        .from(sessions)
        .where(
          inArray(
            sessions.id,
            fixed.map((recap) => recap.sessionId),
          ),
        )
    : [];
  const hashes = new Map(current.map((row) => [row.id, row.hash]));
  const unchanged = fixed.filter((recap) => hashes.get(recap.sessionId) === recap.writtenHash);
  if (unchanged.length < fixed.length && !options.keepRewrittenRecaps) {
    throw new WorldEditError(
      "A recap this fixed has been rewritten since, so it can't be undone. Ask Libby for a new fix instead.",
    );
  }
  for (const recap of unchanged) {
    await tx
      .update(sessions)
      .set({
        recapSections: recap.recapSections,
        recap: recap.recap,
        ...(recap.title !== undefined ? { title: recap.title } : {}),
      })
      .where(eq(sessions.id, recap.sessionId));
  }
  const touched = [...snapshot.pages.map((page) => page.id), ...snapshot.createdPageIds];
  if (touched.length) {
    await tx.delete(worldPageMoments).where(inArray(worldPageMoments.pageId, touched));
    await tx.delete(worldPageRevisions).where(inArray(worldPageRevisions.pageId, touched));
  }
  // Pages a rename moved go back to their old slugs first, since a page
  // put back below may have the slug one of them moved to.
  if (snapshot.slugs?.length) {
    const values = sql.join(
      snapshot.slugs.map((move) => sql`(${move.pageId}::uuid, ${move.from})`),
      sql`, `,
    );
    await tx.execute(sql`
      update ${worldPages} as p set slug = v.slug
      from (values ${values}) as v(id, slug)
      where p.id = v.id`);
  }
  if (snapshot.pages.length) {
    const knownAvatars = snapshot.avatars.length
      ? sql`array[${sql.join(
          snapshot.avatars.map((avatar) => sql`${avatar.id}`),
          sql`, `,
        )}]::uuid[]`
      : sql`array[]::uuid[]`;
    await tx
      .insert(worldPages)
      .values(
        snapshot.pages.map((page) => ({
          ...page,
          createdAt: new Date(page.createdAt),
          updatedAt: new Date(page.updatedAt),
        })),
      )
      .onConflictDoUpdate({
        target: worldPages.id,
        set: {
          slug: sql`excluded.slug`,
          kind: sql`excluded.kind`,
          // An avatar uploaded since the edit (one the snapshot doesn't hold)
          // stays; otherwise the page gets back the one it had (a merge may
          // have given it the merged page's). Decided by id, not by clocks.
          avatarId: sql`case when ${worldPages.avatarId} is not null
            and not (${worldPages.avatarId} = any(${knownAvatars}))
            then ${worldPages.avatarId} else excluded.avatar_id end`,
          memberUserId: sql`excluded.member_user_id`,
          createdInSessionId: sql`excluded.created_in_session_id`,
          updatedAt: new Date(),
        },
      });
  }
  if (snapshot.avatars.length) {
    const values = sql.join(
      snapshot.avatars.map((avatar) => sql`(${avatar.id}::uuid, ${avatar.pageId}::uuid)`),
      sql`, `,
    );
    await tx.execute(sql`
      update ${worldPageAvatars} as a set page_id = v.page_id
      from (values ${values}) as v(id, page_id)
      where a.id = v.id`);
  }
  if (snapshot.createdRedirectIds?.length) {
    await tx
      .delete(worldPageRedirects)
      .where(inArray(worldPageRedirects.id, snapshot.createdRedirectIds));
  }
  // A page a rename moved is back at its old slug (with the page row above),
  // and the slug it moved to now leads back there.
  const restoredRedirects = [
    ...(snapshot.removedRedirects ?? []),
    ...(options.dropMovedSlugs ? [] : (snapshot.slugs ?? [])).map((move) => ({
      slug: move.to,
      pageId: move.pageId,
    })),
  ];
  if (restoredRedirects.length) {
    const [campaign] = snapshot.pages;
    // A slug a page has again, such as the one of a page whose merge this
    // undoes, is that page's address, not a redirect.
    const live = await tx
      .select({ slug: worldPages.slug })
      .from(worldPages)
      .where(
        and(
          eq(worldPages.campaignId, campaign.campaignId),
          inArray(
            worldPages.slug,
            restoredRedirects.map((redirect) => redirect.slug),
          ),
        ),
      );
    const taken = new Set(live.map((page) => page.slug));
    const values = restoredRedirects.filter((redirect) => !taken.has(redirect.slug));
    if (values.length) {
      await tx
        .insert(worldPageRedirects)
        .values(values.map((redirect) => ({ ...redirect, campaignId: campaign.campaignId })))
        .onConflictDoNothing();
    }
  }
  if (snapshot.redirects?.length) {
    const values = sql.join(
      snapshot.redirects.map((redirect) => sql`(${redirect.id}::uuid, ${redirect.pageId}::uuid)`),
      sql`, `,
    );
    await tx.execute(sql`
      update ${worldPageRedirects} as r set page_id = v.page_id
      from (values ${values}) as v(id, page_id)
      where r.id = v.id`);
  }
  if (snapshot.createdPageIds.length) {
    await tx.delete(worldPages).where(inArray(worldPages.id, snapshot.createdPageIds));
  }
  const restored = new Set(unchanged.map((recap) => recap.sessionId));
  await restoreRecapLinks(
    tx,
    (snapshot.carriedRecapLinks ?? []).filter((links) => restored.has(links.sessionId)),
    new Map((snapshot.recapLinks ?? []).map((link) => [link.id, link.pageId])),
  );
  if (snapshot.recapLinks?.length) {
    const values = sql.join(
      snapshot.recapLinks.map((link) => sql`(${link.id}::uuid, ${link.pageId}::uuid)`),
      sql`, `,
    );
    await tx.execute(sql`
      update ${worldRecapLinks} as l set page_id = v.page_id
      from (values ${values}) as v(id, page_id)
      where l.id = v.id`);
  }
  if (snapshot.revisions.length) {
    await tx.insert(worldPageRevisions).values(
      snapshot.revisions.map((revision) => ({
        ...revision,
        // Saved before pages had references.
        content: { ...revision.content, references: revision.content.references ?? [] },
      })),
    );
  }
  if (snapshot.moments.length) await tx.insert(worldPageMoments).values(snapshot.moments);
  await setRelated(tx, snapshot.links);

  await markWorldEditUndone(tx, edit.id, userId);
  await tx
    .update(worldCorrections)
    .set({ retiredAt: new Date() })
    .where(eq(worldCorrections.editId, edit.id));
  return unchanged.length > 0;
}

// The standing notes recaps and world updates follow, oldest first.
export async function listWorldCorrections(campaignId: string): Promise<string[]> {
  const rows = await db
    .select({ note: worldCorrections.note })
    .from(worldCorrections)
    .where(and(eq(worldCorrections.campaignId, campaignId), isNull(worldCorrections.retiredAt)))
    .orderBy(asc(worldCorrections.createdAt));
  return rows.map((row) => row.note);
}

export { listSpellingFixes } from "./spelling-fixes.ts";

export interface WorldPageHistory {
  slug: string;
  kind: WorldPageKind;
  // Oldest first.
  revisions: { sessionId: string; content: WorldPageContent }[];
}

// One page's every revision, found by slug, by any of its current names, or
// by an old slug from before it was renamed or merged.
export async function getWorldPageHistory(
  campaignId: string,
  ref: string,
): Promise<WorldPageHistory | null> {
  const [summary, redirects] = await Promise.all([
    getWorldSummary(campaignId),
    worldRedirects(campaignId),
  ]);
  const key = nameKey(ref);
  const movedTo = redirects.find((redirect) => redirect.slug === ref)?.pageId;
  const page =
    summary.find((candidate) => candidate.slug === ref) ??
    summary.find((candidate) =>
      [candidate.content.name, ...candidate.content.aliases].some((name) => nameKey(name) === key),
    ) ??
    summary.find((candidate) => candidate.id === movedTo);
  if (!page) return null;
  const revisions = await db
    .select({ sessionId: worldPageRevisions.sessionId, content: worldPageRevisions.content })
    .from(worldPageRevisions)
    .innerJoin(sessions, eq(worldPageRevisions.sessionId, sessions.id))
    .where(eq(worldPageRevisions.pageId, page.id))
    .orderBy(asc(sessions.startedAt));
  return { slug: page.slug, kind: page.kind, revisions };
}
