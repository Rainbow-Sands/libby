import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { sessions, worldEdits, worldPageRedirects } from "./schema.ts";
import type { SpellingFix } from "./spelling.ts";
import { nameKey } from "./world-links.ts";
import type { EarlierRetiredNames } from "./world.ts";

// The spelling fixes of every applied edit not undone, oldest first. Stored
// session ledgers and world change records are never rewritten, so readers
// apply these when they show them.
export async function listSpellingFixes(
  campaignId: string,
  queryable: typeof db | DatabaseTransaction = db,
): Promise<SpellingFix[]> {
  const rows = await queryable
    .select({ changes: worldEdits.changes })
    .from(worldEdits)
    .where(
      and(
        eq(worldEdits.campaignId, campaignId),
        isNull(worldEdits.undoneAt),
        sql`${worldEdits.changes} @> '[{"op":"correctSpelling"}]'::jsonb`,
      ),
    )
    .orderBy(asc(worldEdits.createdAt));
  return rows.flatMap((row) =>
    row.changes.flatMap((change) =>
      change.op === "correctSpelling" && change.wrong.trim() && change.right.trim()
        ? [{ wrong: change.wrong.trim(), right: change.right.trim() }]
        : [],
    ),
  );
}

type EditRow = Pick<typeof worldEdits.$inferSelect, "changes" | "pages"> & {
  // Each page the edit touched, as it was then: its id, its slug and the name
  // of its newest revision, from the edit's snapshot.
  touched: { id: string; slug: string; name: string | null }[];
};

// Retires previous, by its name key, and frees name.
function retire(names: Map<string, string>, previous: string, name: string): void {
  names.delete(nameKey(name));
  if (nameKey(previous) && nameKey(previous) !== nameKey(name)) {
    names.set(nameKey(previous), previous);
  }
}

// The names people moved pages away from, read from their applied edits not
// undone (oldest first), for pages edited before revisions kept `retired`.
// Spelling fixes retire their wrong spelling everywhere; renames and fixes
// retire each page's previous name, from the edit's page records or, for edits
// saved before those, the name the page had when the edit was made. A later
// edit giving a name back frees it again. slugById maps each page's id to its
// current slug; a page since merged away passes its names to the page its old
// slug redirects to (redirects: slug to page id), as merges do with `retired`.
export function retiredNamesFromEdits(
  edits: EditRow[],
  slugById: Map<string, string>,
  redirects: Map<string, string> = new Map(),
): EarlierRetiredNames {
  const everywhere = new Map<string, string>();
  const byPage = new Map<string, Map<string, string>>();
  const oldSlugs = new Map<string, string>();
  const forPage = (pageId: string) => {
    let names = byPage.get(pageId);
    if (!names) byPage.set(pageId, (names = new Map()));
    return names;
  };
  for (const edit of edits) {
    for (const page of edit.touched) oldSlugs.set(page.id, page.slug);
    for (const change of edit.changes) {
      if (change.op === "correctSpelling") retire(everywhere, change.wrong.trim(), change.right);
    }
    if (edit.pages) {
      for (const record of edit.pages) {
        const row = record.rows.find((each) => each.label === "Name");
        if (record.change === "edited" && row?.removed[0] && row.added[0]) {
          retire(forPage(record.pageId), row.removed[0], row.added[0]);
        }
      }
      continue;
    }
    for (const change of edit.changes) {
      if (change.op !== "rename") continue;
      const ref = nameKey(change.page);
      const target =
        edit.touched.find((page) => page.slug === change.page.trim()) ??
        edit.touched.find((page) => page.name !== null && nameKey(page.name) === ref);
      if (target?.name) retire(forPage(target.id), target.name, change.name);
    }
  }
  const currentSlug = (pageId: string): string | undefined => {
    const slug = slugById.get(pageId);
    if (slug) return slug;
    const old = oldSlugs.get(pageId);
    const into = old === undefined ? undefined : redirects.get(old);
    return into === undefined ? undefined : slugById.get(into);
  };
  const bySlug = new Map<string, string[]>();
  for (const [pageId, names] of byPage) {
    const slug = currentSlug(pageId);
    if (!slug || !names.size) continue;
    bySlug.set(slug, [...(bySlug.get(slug) ?? []), ...names.values()]);
  }
  return { everywhere: [...everywhere.values()], bySlug };
}

// retiredNamesFromEdits for a campaign's world as it stands.
export async function listEarlierRetiredNames(
  campaignId: string,
  slugById: Map<string, string>,
  queryable: typeof db | DatabaseTransaction = db,
): Promise<EarlierRetiredNames> {
  const snapshot = worldEdits.snapshot;
  const [edits, redirects] = await Promise.all([
    queryable
      .select({
        changes: worldEdits.changes,
        pages: worldEdits.pages,
        // Only each touched page's id, slug and newest name leave the
        // database, never the whole revisions the snapshot holds.
        touched: sql<EditRow["touched"]>`coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', p ->> 'id',
            'slug', p ->> 'slug',
            'name', (
              select r -> 'content' ->> 'name'
              from jsonb_array_elements(${snapshot} -> 'revisions') r
              left join ${sessions} s on s.id = r ->> 'sessionId'
              where r ->> 'pageId' = p ->> 'id'
              order by s.started_at desc nulls last
              limit 1)))
          from jsonb_array_elements(${snapshot} -> 'pages') p), '[]'::jsonb)`,
      })
      .from(worldEdits)
      .where(
        and(
          eq(worldEdits.campaignId, campaignId),
          isNull(worldEdits.undoneAt),
          sql`(${worldEdits.changes} @> '[{"op":"correctSpelling"}]'::jsonb
            or ${worldEdits.changes} @> '[{"op":"rename"}]'::jsonb)`,
        ),
      )
      .orderBy(asc(worldEdits.createdAt)),
    queryable
      .select({ slug: worldPageRedirects.slug, pageId: worldPageRedirects.pageId })
      .from(worldPageRedirects)
      .where(eq(worldPageRedirects.campaignId, campaignId)),
  ]);
  return retiredNamesFromEdits(
    edits,
    slugById,
    new Map(redirects.map((row) => [row.slug, row.pageId])),
  );
}
