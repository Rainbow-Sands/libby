import { describe, expect, it, vi } from "vitest";

vi.mock("@rainbot/db", () => ({}));

const { campaignNames } = await import("./campaign-names.ts");
const { NO_CAMPAIGN_VALUE } = await import("./autocomplete.ts");
const { NOTHING_LINKED_REPLY, pickCampaign } = await import("./pick-campaign.ts");

const linked = (id: string, name: string, dm: string | null = "Morgan", day = 3) => ({
  id,
  name,
  dm,
  createdAt: new Date(Date.UTC(2026, 10, day, 23, 30)),
});
const strahd = linked("c-1", "Curse of Strahd");
const tomb = linked("c-2", "Tomb of Annihilation");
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
    const twin = linked("c-3", "curse of strahd");
    expect(pickCampaign([strahd, twin], "Curse of Strahd")).toEqual({
      reply:
        "More than one campaign in this server has that name. Run `/start` again and pick one from the suggestions instead of typing it.",
    });
    expect(pickCampaign([strahd, twin], "c-3")).toEqual({ campaign: twin });
  });

  // Zero-width space, joiner and word joiner, soft hyphen, direction mark,
  // variation selector and Hangul filler.
  it.each(["\u200b", "\u200d", "\u2060", "\u00ad", "\u200e", "\ufe0f", "\u3164"])(
    "doesn't choose between names that differ only in the invisible %j",
    (invisible) => {
      const vaults = [linked("c-3", "Vault"), linked("c-4", `Vault${invisible}`, "Alex")];
      expect(pickCampaign(vaults, "Vault")).toEqual({
        reply: expect.stringContaining("More than one campaign in this server has that name."),
      });
      expect([...campaignNames(vaults).values()]).toEqual([
        "Vault (DM: Morgan)",
        `Vault${invisible} (DM: Alex)`,
      ]);
    },
  );

  it.each(["", " ", "\u200b", "\u2060"])(
    "doesn't take a name nobody can see for %j, only when it is picked",
    (typed) => {
      const unseen = linked("c-3", "\u200b");
      expect(pickCampaign([unseen, tomb], typed)).toEqual({
        reply: expect.stringContaining("Libby can't find that campaign in this server."),
      });
      expect(pickCampaign([unseen, tomb], "c-3")).toEqual({ campaign: unseen });
    },
  );

  it("takes a name whose characters are typed in another form", () => {
    const cafe = linked("c-3", "Caf\u00e9 2");
    expect(pickCampaign([cafe, tomb], "Cafe\u0301 \uff12")).toEqual({ campaign: cafe });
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

  it("names campaigns of the same name as the suggestions do", () => {
    const { reply } = pickCampaign([strahd, linked("c-3", strahd.name, "Alex"), tomb], null) as {
      reply: string;
    };
    expect(reply.split("\n").slice(1)).toEqual([
      "- Curse of Strahd (DM: Morgan)",
      "- Curse of Strahd (DM: Alex)",
      "- Tomb of Annihilation",
    ]);
  });

  it("shows a name as it is, whatever Markdown it holds", () => {
    const { reply } = pickCampaign([linked("c-3", "*Tomb* of __Doom__")], "x") as { reply: string };
    expect(reply.split("\n")[1]).toBe("- \\*Tomb\\* of \\_\\_Doom\\_\\_");
  });

  it.each([
    ["# Doom", "- \\# Doom"],
    ["[Doom](https://example.com)", "- \\[Doom](https://example.com)"],
    ["[a](https://a.b) [b](https://c.d)", "- \\[a](https://a.b) \\[b](https://c.d)"],
  ])("shows %j as text, not as a heading or a link", (name, line) => {
    const { reply } = pickCampaign([linked("c-3", name)], "x") as { reply: string };
    expect(reply.split("\n")[1]).toBe(line);
  });

  it("stays within what Discord takes", () => {
    const many = Array.from({ length: 60 }, (_, i) => linked(`c-${i}`, `${i} `.padEnd(90, "x")));
    const { reply } = pickCampaign(many, null) as { reply: string };
    expect(reply.length).toBeLessThan(2000);
    const listed = reply.match(/^- /gm)!.length;
    expect(reply).toMatch(new RegExp(`\\nand ${60 - listed} more$`));
  });
});

describe("campaignNames", () => {
  const names = (...campaigns: ReturnType<typeof linked>[]) => [
    ...campaignNames(campaigns).values(),
  ];

  it("adds since when it exists only for one DM's campaigns of the same name", () => {
    expect(
      names(
        linked("a", "The Sunken Library", "Morgan", 3),
        linked("b", "the sunken library", "Morgan", 9),
        linked("c", "The Sunken Library", "Alex"),
        linked("d", "Mirrorways"),
      ),
    ).toEqual([
      "The Sunken Library (DM: Morgan, since Nov 3, 2026)",
      "the sunken library (DM: Morgan, since Nov 9, 2026)",
      "The Sunken Library (DM: Alex)",
      "Mirrorways",
    ]);
  });

  it("adds the time only to those from the same day", () => {
    const later = { ...linked("b", "Vault"), createdAt: new Date("2026-11-03T14:05:00Z") };
    expect(names(linked("a", "Vault"), later, linked("c", "Vault", "Morgan", 9))).toEqual([
      "Vault (DM: Morgan, since Nov 3, 2026, 23:30 UTC)",
      "Vault (DM: Morgan, since Nov 3, 2026, 14:05 UTC)",
      "Vault (DM: Morgan, since Nov 9, 2026)",
    ]);
  });

  it("does without a DM", () => {
    expect(names(linked("a", "Vault", null), linked("b", "Vault", null, 9))).toEqual([
      "Vault (since Nov 3, 2026)",
      "Vault (since Nov 9, 2026)",
    ]);
  });

  it("shortens only the name to the 100 characters of a suggestion", () => {
    const long = "🐉".repeat(100);
    for (const name of names(
      linked("a", long),
      linked("b", long, "Alex"),
      linked("c", "y".repeat(200)),
      linked("d", long, "Sam"),
      linked("e", long, "Sam"),
    )) {
      expect(name.length).toBeLessThanOrEqual(100);
      expect(name).toMatch(
        /^(🐉+… \(DM: (Morgan|Alex|Sam, since Nov 3, 2026, 23:30 UTC)\)|y{99}…)$/u,
      );
    }
  });
});
