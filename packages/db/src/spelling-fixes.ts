import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { worldEdits } from "./schema.ts";
import type { SpellingFix } from "./spelling.ts";
import type { WorldEditSnapshot } from "./world-edit-store.ts";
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
  // Only for edits saved without page records.
  snapshot: Pick<WorldEditSnapshot, "pages" | "revisions"> | null;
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
// saved before those, its snapshot. A later edit giving a name back frees it
// again. slugById maps each page's id to its current slug.
export function retiredNamesFromEdits(
  edits: EditRow[],
  slugById: Map<string, string>,
): EarlierRetiredNames {
  const everywhere = new Map<string, string>();
  const byPage = new Map<string, Map<string, string>>();
  const forPage = (pageId: string) => {
    let names = byPage.get(pageId);
    if (!names) byPage.set(pageId, (names = new Map()));
    return names;
  };
  for (const edit of edits) {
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
      if (change.op !== "rename" || !edit.snapshot) continue;
      const { pages, revisions } = edit.snapshot;
      const ref = nameKey(change.page);
      const target =
        pages.find((row) => row.slug === change.page.trim()) ??
        pages.find((row) =>
          revisions.some(
            (revision) => revision.pageId === row.id && nameKey(revision.content.name) === ref,
          ),
        );
      if (!target) continue;
      for (const revision of revisions) {
        if (revision.pageId === target.id) {
          retire(forPage(target.id), revision.content.name, change.name);
        }
      }
    }
  }
  const bySlug = new Map<string, string[]>();
  for (const [pageId, names] of byPage) {
    const slug = slugById.get(pageId);
    if (slug && names.size) bySlug.set(slug, [...names.values()]);
  }
  return { everywhere: [...everywhere.values()], bySlug };
}

// retiredNamesFromEdits for a campaign's world as it stands.
export async function listEarlierRetiredNames(
  campaignId: string,
  slugById: Map<string, string>,
  queryable: typeof db | DatabaseTransaction = db,
): Promise<EarlierRetiredNames> {
  const edits = await queryable
    .select({
      changes: worldEdits.changes,
      pages: worldEdits.pages,
      // The snapshot holds whole revisions, so only edits without page
      // records send it, and only the parts the names come from.
      snapshot: sql<EditRow["snapshot"]>`case when ${worldEdits.pages} is null
        then jsonb_build_object('pages', ${worldEdits.snapshot} -> 'pages',
          'revisions', ${worldEdits.snapshot} -> 'revisions') end`,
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
    .orderBy(asc(worldEdits.createdAt));
  return retiredNamesFromEdits(edits, slugById);
}
