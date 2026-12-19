import { alias } from "drizzle-orm/pg-core";
import { asc, desc, eq, sql } from "drizzle-orm";
import { db } from "./client.ts";
import type { AdminRoleAction, AdminRoleSource } from "./domain.ts";
import { adminRoleChanges, users } from "./schema.ts";

// Site admin (users.is_admin) changes. Sign-in only ever grants it (from
// ADMIN_DISCORD_IDS, or the dev sign-in's admin box); a site admin revokes it
// on the Members page. Both write a row to admin_role_changes.

// Makes the user a site admin if they aren't one yet, and records the grant.
// One conditional statement, so two sign-ins at once record it once.
export async function grantAdminAtSignIn(
  userId: string,
  source: Extract<AdminRoleSource, "env" | "dev_sign_in">,
): Promise<boolean> {
  const rows = await db.execute<{ id: string }>(sql`
    with granted as (
      update ${users} set is_admin = true, updated_at = now()
      where ${users.id} = ${userId} and ${users.isAdmin} = false
      returning ${users.id}
    )
    insert into ${adminRoleChanges} (user_id, action, source)
    select id, 'grant', ${source} from granted
    returning id
  `);
  return rows.length > 0;
}

export type RevokeAdminResult =
  | "revoked"
  | "self"
  | "last_admin"
  | "not_admin"
  | "actor_not_admin"
  | "not_found";

// Takes admin away from `userId` on `actorId`'s behalf. Nobody removes their
// own, and the last admin always stays. Every admin row is locked first, in
// id order, so two admins revoking each other at once run one after the
// other: the second sees the first's change and finds it is no longer an
// admin (or that only one is left).
export async function revokeAdmin(actorId: string, userId: string): Promise<RevokeAdminResult> {
  if (actorId === userId) return "self";
  return db.transaction(async (tx) => {
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.isAdmin, true))
      .orderBy(asc(users.id))
      .for("update");
    const ids = new Set(admins.map((admin) => admin.id));
    if (!ids.has(actorId)) return "actor_not_admin";
    if (!ids.has(userId)) {
      const [target] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      return target ? "not_admin" : "not_found";
    }
    if (ids.size <= 1) return "last_admin";
    await tx.execute(sql`
      with revoked as (
        update ${users} set is_admin = false, updated_at = now()
        where ${users.id} = ${userId} and ${users.isAdmin} = true
        returning ${users.id}
      )
      insert into ${adminRoleChanges} (user_id, actor_user_id, action, source)
      select id, ${actorId}, 'revoke', 'admin_page' from revoked
    `);
    return "revoked";
  });
}

export interface AdminRoleChange {
  id: string;
  userId: string;
  username: string;
  actorUserId: string | null;
  actorUsername: string | null;
  action: AdminRoleAction;
  source: AdminRoleSource;
  createdAt: Date;
}

export async function listAdminRoleChanges(limit = 20): Promise<AdminRoleChange[]> {
  const actors = alias(users, "actors");
  return db
    .select({
      id: adminRoleChanges.id,
      userId: adminRoleChanges.userId,
      username: users.username,
      actorUserId: adminRoleChanges.actorUserId,
      actorUsername: actors.username,
      action: adminRoleChanges.action,
      source: adminRoleChanges.source,
      createdAt: adminRoleChanges.createdAt,
    })
    .from(adminRoleChanges)
    .innerJoin(users, eq(users.id, adminRoleChanges.userId))
    .leftJoin(actors, eq(actors.id, adminRoleChanges.actorUserId))
    .orderBy(desc(adminRoleChanges.createdAt), desc(adminRoleChanges.id))
    .limit(limit);
}
