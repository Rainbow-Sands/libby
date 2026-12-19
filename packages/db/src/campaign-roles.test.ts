import { describe, expect, it } from "vitest";
import { canManageCampaign } from "./campaign-roles.ts";

describe("canManageCampaign", () => {
  const campaign = { dmId: "dm-1" };

  it("lets the campaign's DM manage it", () => {
    expect(canManageCampaign(campaign, { id: "dm-1", isAdmin: false })).toBe(true);
  });

  it("lets a site admin who isn't in the campaign manage it", () => {
    expect(canManageCampaign(campaign, { id: "admin-1", isAdmin: true })).toBe(true);
  });

  it("refuses anyone else", () => {
    expect(canManageCampaign(campaign, { id: "player-1", isAdmin: false })).toBe(false);
  });

  it("refuses everyone but site admins when the campaign has no DM", () => {
    expect(canManageCampaign({ dmId: null }, { id: "player-1", isAdmin: false })).toBe(false);
    expect(canManageCampaign({ dmId: null }, { id: "admin-1", isAdmin: true })).toBe(true);
  });
});
