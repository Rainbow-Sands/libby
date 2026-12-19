import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { closeDb, db } from "./client.ts";
import { getSessionDeletionPlan, setWorldPageAvatar } from "./index.ts";
import { applyEdit, DM, remove, twoSessionWorld, worldOf } from "./testing/world-fixtures.ts";

// Session deletion with the database's session time zone set to one that
// isn't UTC (and isn't a whole hour off it), from PR #78's second review:
// whatever deletion compares must not mix the two clocks.

beforeAll(async () => {
  const [row] = await db.execute<{ name: string }>(sql`select current_database() as name`);
  await db.execute(sql.raw(`alter database ${row!.name} set timezone = 'America/St_Johns'`));
  await closeDb();
});

describe("session deletion in a non-UTC session time zone", () => {
  test("TZ-M: an avatar uploaded after an Ask Libby change keeps showing", async () => {
    const world = await twoSessionWorld();
    await applyEdit(world.campaignId, {
      summary: "Fix the key's summary",
      remember: null,
      changes: [{ op: "setSummary", page: "silver-key", summary: "The bell key." }],
    });
    const avatarId = await setWorldPageAvatar(
      world.keyId,
      {
        bucket: "libby-artifacts",
        objectKey: "k.webp",
        contentType: "image/webp",
        byteSize: 1,
        sha256: "0".repeat(64),
      },
      DM,
    );
    await remove(world.campaignId, world.accident);
    const [key] = await db.execute<{ avatar_id: string | null }>(
      sql`select avatar_id from world_pages where id = ${world.keyId}`,
    );
    expect(key!.avatar_id).toBe(avatarId);
  });

  test("TZ-all: the main rollback still restores the world exactly", async () => {
    const world = await twoSessionWorld();
    await applyEdit(world.campaignId, {
      summary: "Rename the key",
      remember: null,
      changes: [{ op: "rename", page: "silver-key", name: "Bell Key", keepOldName: false }],
    });
    const plan = await getSessionDeletionPlan(world.campaignId, world.accident);
    expect(plan.rollback?.edits).toHaveLength(1);
    await remove(world.campaignId, world.accident);
    expect(await worldOf(world.campaignId)).toEqual(world.before);
  });
});
