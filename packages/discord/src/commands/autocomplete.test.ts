import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ getCampaignsForGuild: vi.fn() }));
vi.mock("@rainbot/db", () => db);

const { NO_CAMPAIGN_VALUE, campaignAutocomplete, isCampaignId } = await import("./autocomplete.ts");

type Interaction = Parameters<typeof campaignAutocomplete>[0];

function fakeInteraction(typed: string, guildId: string | null = "guild-1") {
  return {
    guildId,
    options: { getFocused: () => typed },
    respond: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("campaignAutocomplete", () => {
  it("suggests the guild's campaigns that match what was typed", async () => {
    db.getCampaignsForGuild.mockResolvedValue([
      { id: "c-1", name: "Curse of Strahd" },
      { id: "c-2", name: "Tomb of Annihilation" },
    ]);
    const interaction = fakeInteraction("strahd");

    await campaignAutocomplete(interaction as unknown as Interaction);

    expect(interaction.respond).toHaveBeenCalledWith([{ name: "Curse of Strahd", value: "c-1" }]);
  });

  it.each(["curse of strahd ", "Curse  of", "of strahd e\u0301", "\u200bcurse", "\uff23urse"])(
    "suggests a campaign that /start would take for %j",
    async (typed) => {
      db.getCampaignsForGuild.mockResolvedValue([
        { id: "c-1", name: "Curse of  Strahd \u00c9lite" },
      ]);
      const interaction = fakeInteraction(typed);

      await campaignAutocomplete(interaction as unknown as Interaction);

      expect(interaction.respond).toHaveBeenCalledWith([
        { name: "Curse of  Strahd \u00c9lite", value: "c-1" },
      ]);
    },
  );

  it("tells campaigns of the same name apart, and each keeps its own id", async () => {
    const twin = { name: "Vault", dm: "Morgan" };
    db.getCampaignsForGuild.mockResolvedValue([
      { ...twin, id: "c-1", createdAt: new Date("2026-11-03T00:05:00Z") },
      { ...twin, id: "c-2", createdAt: new Date("2026-11-03T14:05:00Z") },
    ]);
    const interaction = fakeInteraction("vault");

    await campaignAutocomplete(interaction as unknown as Interaction);

    expect(interaction.respond).toHaveBeenCalledWith([
      { name: "Vault (DM: Morgan, since Nov 3, 2026, 00:05 UTC)", value: "c-1" },
      { name: "Vault (DM: Morgan, since Nov 3, 2026, 14:05 UTC)", value: "c-2" },
    ]);
  });

  it("points at /link-campaign when no campaign is linked", async () => {
    db.getCampaignsForGuild.mockResolvedValue([]);
    const interaction = fakeInteraction("");

    await campaignAutocomplete(interaction as unknown as Interaction);

    expect(interaction.respond).toHaveBeenCalledWith([
      { name: "No linked campaigns — run /link-campaign", value: NO_CAMPAIGN_VALUE },
    ]);
  });

  it("points at /link-campaign when nothing matches", async () => {
    db.getCampaignsForGuild.mockResolvedValue([{ id: "c-1", name: "Curse of Strahd" }]);
    const interaction = fakeInteraction("xyz");

    await campaignAutocomplete(interaction as unknown as Interaction);

    expect(interaction.respond).toHaveBeenCalledWith([
      {
        name: "No linked campaign matches — run /link-campaign to link another",
        value: NO_CAMPAIGN_VALUE,
      },
    ]);
  });
});

describe("isCampaignId", () => {
  it("accepts a UUID and rejects typed text or the hint value", () => {
    expect(isCampaignId("3f2c1a7e-9b1d-4c3e-8f2a-1b2c3d4e5f60")).toBe(true);
    expect(isCampaignId("Curse of Strahd")).toBe(false);
    expect(isCampaignId(NO_CAMPAIGN_VALUE)).toBe(false);
  });
});
