// In-memory campaign membership for route tests. Access comes only from
// Libby's own records, as in @rainbot/db: campaign roles (DM, player) and the
// site admin flag. Nothing here knows about Discord server permissions, so a
// test passes only if the handler decides from those records alone.
import type { CampaignAccess, CampaignDetail, CampaignDmState } from "@rainbot/db";
import { vi } from "vitest";

export const CAMPAIGN = "11111111-1111-4111-8111-111111111111";
export const OTHER_CAMPAIGN = "22222222-2222-4222-8222-222222222222";
export const MISSING_CAMPAIGN = "99999999-9999-4999-8999-999999999999";

type Role = "dm" | "player";

// The people every access test runs through.
export const DM = "dm";
export const PLAYER = "player";
// A site admin who is not in the campaign.
export const ADMIN = "admin";
// Never in the campaign.
export const OUTSIDER = "outsider";
// Was a player until the DM removed them.
export const REMOVED = "removed";

export const access = {
  campaigns: new Map<string, string>(),
  members: new Map<string, Map<string, Role>>(),
  admins: new Set<string>(),
};

export function resetAccess(): void {
  access.campaigns = new Map([
    [CAMPAIGN, "The Sunken Library"],
    [OTHER_CAMPAIGN, "Elsewhere"],
  ]);
  access.members = new Map([
    [
      CAMPAIGN,
      new Map<string, Role>([
        [DM, "dm"],
        [PLAYER, "player"],
        [REMOVED, "player"],
      ]),
    ],
    // The outsider runs their own campaign, which grants nothing here.
    [OTHER_CAMPAIGN, new Map<string, Role>([[OUTSIDER, "dm"]])],
  ]);
  access.admins = new Set([ADMIN]);
  removeMember(CAMPAIGN, REMOVED);
}

export function removeMember(campaignId: string, userId: string): void {
  access.members.get(campaignId)?.delete(userId);
}

function rolesIn(campaignId: string): Map<string, Role> {
  return access.members.get(campaignId) ?? new Map();
}

export const accessQueries = {
  isAdmin: vi.fn(async (userId: string) => access.admins.has(userId)),
  getCampaignAccess: vi.fn(async (campaignId: string, userId: string): Promise<CampaignAccess> => {
    const isAdmin = access.admins.has(userId);
    const isMember = rolesIn(campaignId).has(userId);
    return { isAdmin, isMember, canAccess: isAdmin || isMember };
  }),
  getCampaignMeta: vi.fn(async (campaignId: string) => {
    const name = access.campaigns.get(campaignId);
    if (!name) return null;
    const dm = [...rolesIn(campaignId)].find(([, role]) => role === "dm")?.[0] ?? null;
    // Linked to a Discord server, which plays no part in who manages it.
    return { guildId: "guild-1", name, dmId: dm };
  }),
  getCampaignName: vi.fn(async (campaignId: string) => access.campaigns.get(campaignId) ?? null),
  getCampaignDetail: vi.fn(async (campaignId: string): Promise<CampaignDetail | null> => {
    const name = access.campaigns.get(campaignId);
    if (!name) return null;
    return {
      id: campaignId,
      name,
      description: null,
      linked: true,
      members: [...rolesIn(campaignId)].map(([id, role]) => ({
        id,
        username: id,
        role,
        characterName: role === "player" ? `${id}'s character` : null,
      })),
      sessions: [],
    };
  }),
  // Every campaign here can run: its DM is paid up. Billing has its own tests.
  getCampaignDmState: vi.fn(async (campaignId: string): Promise<CampaignDmState> => {
    const dm = [...rolesIn(campaignId)].find(([, role]) => role === "dm")?.[0] ?? null;
    return {
      dm: dm
        ? {
            id: dm,
            username: dm,
            hasDmAccess: true,
            dmFreeAccessSince: null,
            dmCreditUntil: null,
            subscriptionStatus: "active",
            subscriptionRenewsAt: null,
            subscriptionCancelsAtPeriodEnd: false,
            billingSubscriptionId: null,
          }
        : null,
      trial: { limit: 0, used: 0, remaining: 0 },
      onTrial: false,
      canRun: true,
      pausedFor: null,
    };
  }),
};

export function resetAccessQueries(): void {
  for (const query of Object.values(accessQueries)) query.mockClear();
}
