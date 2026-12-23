import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { billingChanged } from "./billing-waits.ts";
import { db } from "./client.ts";
import { DM_SUBSCRIPTION_STATUSES, type SubscriptionStatus } from "./domain.ts";
import { campaigns, dmAccessGrants, users } from "./schema.ts";

const DM_STATUS_LIST = sql.raw(DM_SUBSCRIPTION_STATUSES.map((status) => `'${status}'`).join(", "));

// What the caller needs to keep the billing provider in step with a change to
// a user's credit: their subscription, if any, and the credit date now.
export interface DmCreditChange {
  applied: boolean;
  creditUntil: Date | null;
  billingSubscriptionId: string | null;
  subscriptionStatus: SubscriptionStatus;
}

export interface GrantDmCreditInput {
  userId: string;
  months: number;
  source: "admin" | "sponsor";
  actorUserId: string | null;
  campaignId?: string | null;
  // A sponsored grant's checkout. Applying the same checkout again changes
  // nothing and returns applied: false.
  checkoutId?: string | null;
}

// Adds months of credit. Credit stacks: it starts from whichever is latest of
// now, the credit already held, and the end of a paid period, so months given
// to a subscriber are added after what they have paid for. The caller then
// defers the subscription's next charge to the new credit date.
export async function grantDmCredit(input: GrantDmCreditInput): Promise<DmCreditChange> {
  if (!Number.isInteger(input.months) || input.months < 1) {
    throw new Error(`Credit must be a whole number of months, got ${input.months}`);
  }
  const change = await db.transaction(async (tx) => {
    const [grant] = await tx
      .insert(dmAccessGrants)
      .values({
        userId: input.userId,
        action: "credit",
        source: input.source,
        months: input.months,
        actorUserId: input.actorUserId,
        campaignId: input.campaignId ?? null,
        checkoutId: input.checkoutId ?? null,
      })
      .onConflictDoNothing({ target: dmAccessGrants.checkoutId })
      .returning({ id: dmAccessGrants.id });

    if (!grant) {
      const [user] = await tx
        .select({
          creditUntil: users.dmCreditUntil,
          billingSubscriptionId: users.billingSubscriptionId,
          subscriptionStatus: users.subscriptionStatus,
        })
        .from(users)
        .where(eq(users.id, input.userId));
      if (!user) throw new Error(`No user ${input.userId} to credit`);
      return { applied: false, ...user };
    }

    const [user] = await tx
      .update(users)
      .set({
        dmCreditUntil: sql`greatest(
          now(),
          coalesce(${users.dmCreditUntil}, now()),
          case when ${users.subscriptionStatus} in (${DM_STATUS_LIST})
            then coalesce(${users.subscriptionRenewsAt}, now()) else now() end
        ) + make_interval(months => ${input.months}::int)`,
        updatedAt: new Date(),
      })
      .where(eq(users.id, input.userId))
      .returning({
        creditUntil: users.dmCreditUntil,
        billingSubscriptionId: users.billingSubscriptionId,
        subscriptionStatus: users.subscriptionStatus,
      });
    if (!user) throw new Error(`No user ${input.userId} to credit`);

    await tx
      .update(dmAccessGrants)
      .set({ creditUntil: user.creditUntil })
      .where(eq(dmAccessGrants.id, grant.id));
    return { applied: true, ...user };
  });
  await billingChanged(input.userId);
  return change;
}

// Takes away all of a user's credit. Returns applied: false when they had none.
export async function revokeDmCredit(userId: string, actorUserId: string): Promise<DmCreditChange> {
  return db.transaction(async (tx) => {
    const [user] = await tx
      .update(users)
      .set({ dmCreditUntil: null, updatedAt: new Date() })
      .where(and(eq(users.id, userId), isNotNull(users.dmCreditUntil)))
      .returning({
        billingSubscriptionId: users.billingSubscriptionId,
        subscriptionStatus: users.subscriptionStatus,
      });
    if (!user) {
      return {
        applied: false,
        creditUntil: null,
        billingSubscriptionId: null,
        subscriptionStatus: "none",
      };
    }
    await tx.insert(dmAccessGrants).values({
      userId,
      action: "revoke_credit",
      source: "admin",
      actorUserId,
    });
    return { applied: true, creditUntil: null, ...user };
  });
}

// Gives or takes away indefinite free access. Returns false when the user is
// gone or already in that state, and writes no audit row then.
export async function setDmFreeAccess(
  userId: string,
  actorUserId: string,
  on: boolean,
): Promise<boolean> {
  const changed = await db.transaction(async (tx) => {
    const now = new Date();
    const updated = await tx
      .update(users)
      .set({ dmFreeAccessSince: on ? now : null, updatedAt: now })
      .where(
        and(
          eq(users.id, userId),
          on ? isNull(users.dmFreeAccessSince) : isNotNull(users.dmFreeAccessSince),
        ),
      )
      .returning({ id: users.id });
    if (updated.length === 0) return false;
    await tx.insert(dmAccessGrants).values({
      userId,
      action: on ? "free_access" : "revoke_free_access",
      source: "admin",
      actorUserId,
    });
    return true;
  });
  if (changed && on) await billingChanged(userId);
  return changed;
}

export interface DmSponsorship {
  id: string;
  sponsorId: string | null;
  sponsorName: string | null;
  campaignId: string | null;
  campaignName: string | null;
  months: number;
  createdAt: Date;
}

// Months players have sponsored for a DM, newest first: who is covering them.
export async function listDmSponsorships(userId: string, limit = 20): Promise<DmSponsorship[]> {
  const sponsor = alias(users, "sponsor");
  const rows = await db
    .select({
      id: dmAccessGrants.id,
      sponsorId: dmAccessGrants.actorUserId,
      sponsorName: sponsor.username,
      campaignId: dmAccessGrants.campaignId,
      campaignName: campaigns.name,
      months: dmAccessGrants.months,
      createdAt: dmAccessGrants.createdAt,
    })
    .from(dmAccessGrants)
    .leftJoin(sponsor, eq(sponsor.id, dmAccessGrants.actorUserId))
    .leftJoin(campaigns, eq(campaigns.id, dmAccessGrants.campaignId))
    .where(and(eq(dmAccessGrants.userId, userId), eq(dmAccessGrants.source, "sponsor")))
    .orderBy(desc(dmAccessGrants.createdAt))
    .limit(limit);
  return rows.map((row) => ({ ...row, months: row.months ?? 0 }));
}
