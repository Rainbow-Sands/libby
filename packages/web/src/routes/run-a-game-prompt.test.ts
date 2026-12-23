import { render } from "svelte/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrialState } from "@rainbot/db";
import { PLAYER } from "../test/campaign-access.ts";
import { formRequest, outcome, routeEvent } from "../test/route.ts";

// What someone with no campaigns and no DM access is told about running a
// game: with billing on, how to start in Libby; with billing off, that a site
// admin gives access.

const state = vi.hoisted(() => ({
  billing: null as object | null,
  trial: { limit: 0, used: 0, remaining: 0 } as TrialState,
}));

vi.mock("$app/state", () => ({ page: { url: new URL("http://localhost/") } }));
vi.mock("$lib/server/billing", () => ({
  get billing() {
    return state.billing;
  },
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  getCampaignsForUser: vi.fn(async () => []),
  getCampaignSessionStats: vi.fn(async () => new Map()),
  canCreateCampaigns: vi.fn(async () => state.trial.remaining > 0),
  getDmAccount: vi.fn(async () => ({ hasDmAccess: false, trial: state.trial })),
}));

const home = await import("./+page.server.ts");
const { default: HomePage } = await import("./+page.svelte");
const newCampaign = await import("./campaigns/new/+page.server.ts");

const NOBODY = /whoever|set Libby up|your admin|Libby admin|Libby team|few Dungeon Masters/i;

async function homePage(): Promise<{ text: string; links: (string | undefined)[] }> {
  const data = await home.load(routeEvent(home.load, { user: PLAYER }) as never);
  const { body } = render(HomePage, {
    props: { data: { ...(data as object), user: { id: PLAYER, username: PLAYER } } as never },
  });
  return {
    text: body
      .replace(/<!--.*?-->/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .replace(/ ([.,])/g, "$1"),
    links: [...body.matchAll(/<a[^>]*href="([^"]*)"/g)].map((match) => match[1]),
  };
}

function createCampaign() {
  return outcome(() =>
    newCampaign.actions.default!(
      routeEvent(newCampaign.actions.default!, {
        user: PLAYER,
        request: formRequest({ name: "Stormwreck" }),
      }) as never,
    ),
  );
}

describe("with billing on", () => {
  beforeEach(() => {
    state.billing = {};
    state.trial = { limit: 3, used: 0, remaining: 3 };
  });

  it("offers the free trial and links straight to a new campaign", async () => {
    const { text, links } = await homePage();
    expect(text).toContain(
      "Want to run a game? Your first 3 sessions with Libby are free, no card needed. See what it costs after that.",
    );
    expect(links).toEqual(["/run-a-game", "/campaigns/new"]);
    expect(text).not.toMatch(NOBODY);
    // The link leads to the form, not a refusal.
    expect(
      await outcome(() =>
        newCampaign.load(routeEvent(newCampaign.load, { user: PLAYER }) as never),
      ),
    ).toMatchObject({ kind: "ok", value: { trial: state.trial } });
  });

  it("counts only the free sessions left", async () => {
    state.trial = { limit: 3, used: 2, remaining: 1 };
    const { text, links } = await homePage();
    expect(text).toContain("You have 1 free session left with Libby, no card needed.");
    expect(text).not.toContain("first 3 sessions");
    expect(links).toContain("/campaigns/new");
  });

  it.each([
    ["used up", { limit: 3, used: 3, remaining: 0 }, "You've used your 3 free sessions. Subscribe"],
    ["not offered", { limit: 0, used: 0, remaining: 0 }, "Want to run a game? Subscribe"],
  ])("points at subscribing when the trial is %s", async (_case, trial, words) => {
    state.trial = trial;
    const { text, links } = await homePage();
    expect(text).toContain(words);
    expect(text).not.toMatch(/are free|sessions? left/);
    expect(text).not.toMatch(NOBODY);
    expect(links).toEqual(["/run-a-game"]);
    expect(await createCampaign()).toMatchObject({ kind: "redirect", location: "/run-a-game" });
  });
});

describe("with billing off", () => {
  beforeEach(() => {
    state.billing = null;
    state.trial = { limit: 0, used: 0, remaining: 0 };
  });

  it("says a site admin gives access, with no trial, price or link", async () => {
    const { text, links } = await homePage();
    expect(text).toContain(
      "Want to run a game? Libby needs a site admin to give you access first.",
    );
    expect(text).not.toMatch(/free|subscribe|cost/i);
    expect(text).not.toMatch(NOBODY);
    expect(links).toEqual([]);
  });

  it("says the same when a new campaign is refused", async () => {
    expect(await createCampaign()).toEqual({
      kind: "error",
      status: 403,
      message: "Libby needs a site admin to give you access before you can start a campaign.",
    });
  });
});
