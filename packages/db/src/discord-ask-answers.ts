import { eq, sql } from "drizzle-orm";
import { db } from "./client.ts";
import { discordAskAnswers } from "./schema.ts";

// How long a reply to an answer still counts as a follow-up question. After
// that, asking again needs a mention.
export const ASK_ANSWER_RETENTION_DAYS = 30;

// Records the Discord messages of an Ask Libby answer, and prunes the ones
// past retention in the same statement.
export async function recordAskAnswers(messageIds: string[]): Promise<void> {
  if (messageIds.length === 0) return;
  const values = sql.join(
    messageIds.map((id) => sql`(${id})`),
    sql`, `,
  );
  await db.execute(sql`
    with pruned as (
      delete from ${discordAskAnswers}
      where ${discordAskAnswers.createdAt} < now() - make_interval(days => ${ASK_ANSWER_RETENTION_DAYS})
    )
    insert into ${discordAskAnswers} (message_id) values ${values}
    on conflict do nothing
  `);
}

// Whether a Discord message is one of Libby's Ask Libby answers.
export async function isAskAnswer(messageId: string): Promise<boolean> {
  const [row] = await db
    .select({ messageId: discordAskAnswers.messageId })
    .from(discordAskAnswers)
    .where(eq(discordAskAnswers.messageId, messageId))
    .limit(1);
  return Boolean(row);
}
