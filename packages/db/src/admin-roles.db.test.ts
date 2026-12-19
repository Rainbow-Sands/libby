import { asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { listAdminRoleChanges, revokeAdmin } from "./admin-roles.ts";
import { recordUserSignIn } from "./campaigns.ts";
import { db } from "./client.ts";
import { adminRoleChanges, users } from "./schema.ts";

const ADA = { id: "100000000000000001", username: "Ada" };
const BEA = { id: "100000000000000002", username: "Bea" };
const CAL = { id: "100000000000000003", username: "Cal" };

async function adminIds(): Promise<string[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.isAdmin, true))
    .orderBy(asc(users.id));
  return rows.map((row) => row.id);
}

async function changes() {
  return db
    .select({
      userId: adminRoleChanges.userId,
      actorUserId: adminRoleChanges.actorUserId,
      action: adminRoleChanges.action,
      source: adminRoleChanges.source,
    })
    .from(adminRoleChanges)
    .orderBy(asc(adminRoleChanges.createdAt));
}

// Resolves once `count` other connections are waiting on a row lock.
async function lockWaiters(count: number): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const [row] = await db.execute<{ waiting: number }>(sql`
      select count(*)::int as waiting from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'
    `);
    if (row!.waiting >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`never saw ${count} connections waiting on a lock`);
}

describe("admin granted at sign-in", () => {
  it("records the grant once, from ADMIN_DISCORD_IDS", async () => {
    await recordUserSignIn(ADA, { isAdmin: true });
    await recordUserSignIn(ADA, { isAdmin: true });
    await Promise.all([
      recordUserSignIn(BEA, { isAdmin: true }),
      recordUserSignIn(BEA, { isAdmin: true }),
    ]);
    await recordUserSignIn(CAL);

    expect(await adminIds()).toEqual([ADA.id, BEA.id]);
    expect(await changes()).toEqual([
      { userId: ADA.id, actorUserId: null, action: "grant", source: "env" },
      { userId: BEA.id, actorUserId: null, action: "grant", source: "env" },
    ]);
  });

  it("names the dev sign-in as the source when it grants", async () => {
    await recordUserSignIn(ADA, { isAdmin: true, source: "dev_sign_in" });
    expect(await changes()).toEqual([
      { userId: ADA.id, actorUserId: null, action: "grant", source: "dev_sign_in" },
    ]);
  });

  it("grants again at the next sign-in after a revoke, while still listed", async () => {
    await recordUserSignIn(ADA, { isAdmin: true });
    await recordUserSignIn(BEA, { isAdmin: true });
    expect(await revokeAdmin(ADA.id, BEA.id)).toBe("revoked");
    expect(await adminIds()).toEqual([ADA.id]);

    await recordUserSignIn(BEA, { isAdmin: true });
    expect(await adminIds()).toEqual([ADA.id, BEA.id]);
    expect((await changes()).map((change) => change.action)).toEqual([
      "grant",
      "grant",
      "revoke",
      "grant",
    ]);
  });
});

describe("revokeAdmin", () => {
  beforeEach(async () => {
    await recordUserSignIn(ADA, { isAdmin: true });
    await recordUserSignIn(BEA, { isAdmin: true });
    await recordUserSignIn(CAL);
  });

  it("removes another admin and records who did it", async () => {
    expect(await revokeAdmin(ADA.id, BEA.id)).toBe("revoked");
    expect(await adminIds()).toEqual([ADA.id]);
    expect((await changes()).at(-1)).toEqual({
      userId: BEA.id,
      actorUserId: ADA.id,
      action: "revoke",
      source: "admin_page",
    });
    const [latest] = await listAdminRoleChanges();
    expect(latest).toMatchObject({
      username: "Bea",
      actorUsername: "Ada",
      action: "revoke",
      source: "admin_page",
    });
  });

  it("refuses to remove your own admin", async () => {
    expect(await revokeAdmin(ADA.id, ADA.id)).toBe("self");
    expect(await adminIds()).toEqual([ADA.id, BEA.id]);
  });

  it("refuses to remove the last admin", async () => {
    expect(await revokeAdmin(ADA.id, BEA.id)).toBe("revoked");
    // Ada is the last admin: she can't remove herself, and nobody else is an
    // admin who could. (Only a race reaches the count check itself; see below.)
    expect(await revokeAdmin(ADA.id, ADA.id)).toBe("self");
    expect(await revokeAdmin(BEA.id, ADA.id)).toBe("actor_not_admin");
    expect(await adminIds()).toEqual([ADA.id]);
  });

  it("refuses someone who isn't an admin", async () => {
    expect(await revokeAdmin(CAL.id, BEA.id)).toBe("actor_not_admin");
    expect(await adminIds()).toEqual([ADA.id, BEA.id]);
    expect((await changes()).filter((change) => change.action === "revoke")).toEqual([]);
  });

  it("says when the member isn't an admin or doesn't exist", async () => {
    expect(await revokeAdmin(ADA.id, CAL.id)).toBe("not_admin");
    expect(await revokeAdmin(ADA.id, "199999999999999999")).toBe("not_found");
  });

  it("keeps one admin when two admins remove each other at once", async () => {
    // Hold the admin rows so both revokes are queued behind the lock, then
    // let them go together. The revokes start only once the holder has the
    // lock: otherwise one of them can take it first and finish before the
    // other waits, and the holder then waits for a release that never comes.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const acquired = new Promise<void>((resolve) => (locked = resolve));
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.isAdmin, true)).for("update");
      locked();
      await held;
    });
    let results: Promise<string[]>;
    try {
      await Promise.race([acquired, holder]);
      results = Promise.all([revokeAdmin(ADA.id, BEA.id), revokeAdmin(BEA.id, ADA.id)]);
      await lockWaiters(2);
    } finally {
      release();
      await holder;
    }

    expect((await results).toSorted()).toEqual(["actor_not_admin", "revoked"]);
    expect(await adminIds()).toHaveLength(1);
    expect((await changes()).filter((change) => change.action === "revoke")).toHaveLength(1);
  });
});
