import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import { worldEdits } from "./schema.ts";
import type { SpellingFix } from "./spelling.ts";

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
