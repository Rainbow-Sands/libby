import { eq, sql } from "drizzle-orm";
import { db } from "./client.ts";
import type { RecorderProblemKind, RecorderProblemState } from "./domain.ts";
import { recorderProblems } from "./schema.ts";

// What keeps the bot from recording as it should, which only the bot can see. It
// checks at startup, at every /start and every few minutes, and takes the entry
// away itself, so nobody marks it handled. One whose bot is down stays, with the
// time of its last check.
export interface RecorderProblem {
  kind: RecorderProblemKind;
  state: RecorderProblemState;
  since: Date;
  checkedAt: Date;
}

const now = sql<Date>`(now() at time zone 'UTC')`;

// What a check found; null when all is well. `since` is when this state began.
export async function saveRecorderProblem(
  kind: RecorderProblemKind,
  state: RecorderProblemState | null,
): Promise<void> {
  const p = recorderProblems;
  if (state === null) {
    await db.delete(p).where(eq(p.kind, kind));
    return;
  }
  await db
    .insert(p)
    .values({ kind, state, since: now, checkedAt: now })
    .onConflictDoUpdate({
      target: p.kind,
      set: {
        state,
        checkedAt: now,
        since: sql`case when ${p.state} = ${state} then ${p.since} else ${now} end`,
      },
    });
}

export async function getRecorderProblem(
  kind: RecorderProblemKind,
): Promise<RecorderProblem | null> {
  const [row] = await db.select().from(recorderProblems).where(eq(recorderProblems.kind, kind));
  return row ?? null;
}
