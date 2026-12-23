import { describe, expect, it, vi } from "vitest";

vi.mock("@rainbot/db", () => ({}));

const { NO_CAMPAIGN_VALUE } = await import("./autocomplete.ts");
const { NOTHING_LINKED_REPLY, pickCampaign } = await import("./pick-campaign.ts");

const strahd = { id: "c-1", name: "Curse of Strahd" };
const tomb = { id: "c-2", name: "Tomb of Annihilation" };
const both = [strahd, tomb];
const NOT_FOUND =
  "Libby can't find that campaign in this server. Run `/start` again and pick one of these:\n- Curse of Strahd\n- Tomb of Annihilation";

describe("pickCampaign", () => {
  it("takes the campaign that was picked", () => {
    expect(pickCampaign(both, "c-2")).toEqual({ campaign: tomb });
  });

  it.each(["Curse of Strahd", "curse of strahd", "  Curse  of Strahd "])(
    "takes one typed by its name: %j",
    (typed) => {
      expect(pickCampaign(both, typed)).toEqual({ campaign: strahd });
    },
  );

  it.each(["Curse", "Curse of Strahd 2", "", NO_CAMPAIGN_VALUE, "c-9"])(
    "never guesses, but offers the choices for %j",
    (typed) => {
      expect(pickCampaign(both, typed)).toEqual({ reply: NOT_FOUND });
    },
  );

  it("doesn't take the only campaign for another name", () => {
    expect(pickCampaign([strahd], "Tomb of Annihilation")).toEqual({
      reply:
        "Libby can't find that campaign in this server. Run `/start` again and pick one of these:\n- Curse of Strahd",
    });
  });

  it("doesn't choose between campaigns of the same name", () => {
    const twin = { id: "c-3", name: "curse of strahd" };
    expect(pickCampaign([strahd, twin], "Curse of Strahd")).toEqual({
      reply:
        "More than one campaign in this server has that name. Run `/start` again and pick one from the suggestions instead of typing it.",
    });
    expect(pickCampaign([strahd, twin], "c-3")).toEqual({ campaign: twin });
  });

  it("takes the only campaign when none is given, and offers the choices of several", () => {
    expect(pickCampaign([strahd], null)).toEqual({ campaign: strahd });
    expect(pickCampaign(both, null)).toEqual({
      reply:
        "This server has more than one campaign. Run `/start` again and pick one of these:\n- Curse of Strahd\n- Tomb of Annihilation",
    });
  });

  it("points at /link-campaign when none is linked", () => {
    for (const asked of [null, "c-1", NO_CAMPAIGN_VALUE]) {
      expect(pickCampaign([], asked)).toEqual({ reply: NOTHING_LINKED_REPLY });
    }
  });

  it("stays within what Discord takes", () => {
    const many = Array.from({ length: 100 }, (_, i) => ({
      id: `c-${i}`,
      name: "x".repeat(100),
    }));
    const { reply } = pickCampaign(many, null) as { reply: string };
    expect(reply.length).toBeLessThan(2000);
    expect(reply).toMatch(/- …$/);
  });
});
