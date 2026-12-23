import { render } from "svelte/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SubscriptionStatus, TrialState } from "@rainbot/db";
import { PLAYER } from "../test/campaign-access.ts";
import { formRequest, outcome, routeEvent } from "../test/route.ts";

// What someone with no campaigns and no DM access is told about running a
// game: with billing on, how to start in Libby; with billing off, that Libby
// isn't taking on everyone, without sending them to an admin.

const state = vi.hoisted(() => ({
  billing: null as object | null,
  trial: { limit: 0, used: 0, remaining: 0 } as TrialState,
  hasDmAccess: false,
  subscriptionStatus: "none" as SubscriptionStatus,
  dmCreditUntil: null as Date | null,
  subscriptionRenewsAt: null as Date | null,
  price: null as object | null,
}));

vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/navigation", () => ({ goto: () => {} }));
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
  createCampaign: vi.fn(async () => ({ id: "new-id" })),
  getDmAccount: vi.fn(async () => ({
    hasDmAccess: state.hasDmAccess,
    subscriptionStatus: state.subscriptionStatus,
    dmCreditUntil: state.dmCreditUntil,
    subscriptionRenewsAt: state.subscriptionRenewsAt,
    trial: state.trial,
  })),
}));

const home = await import("./+page.server.ts");
const { default: HomePage } = await import("./+page.svelte");
const newCampaign = await import("./campaigns/new/+page.server.ts");
const { default: NewCampaignPage } = await import("./campaigns/new/+page.svelte");
const runAGame = await import("./run-a-game/+page.server.ts");
const { default: RunAGamePage } = await import("./run-a-game/+page.svelte");
const { createCampaign: createCampaignQuery } = await import("@rainbot/db");

// Nobody is sent to whoever runs Libby, in either mode.
const NOBODY = /whoever|set Libby up|\badmin|Libby team/i;
// Only for billing off: with billing on, anyone can subscribe.
const FEW = /few Dungeon Masters/i;

const PRICE = { amount: 1000, currency: "CAD", interval: "month", intervalCount: 1 };

beforeEach(() => {
  vi.clearAllMocks();
  state.hasDmAccess = false;
  state.subscriptionStatus = "none";
  state.dmCreditUntil = null;
  state.subscriptionRenewsAt = null;
  state.price = PRICE;
});

function read(body: string): {
  text: string;
  links: (string | undefined)[];
  buttons: string[];
} {
  return {
    text: body
      .replace(/<!--.*?-->/g, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .replace(/ ([.,])/g, "$1"),
    links: [...body.matchAll(/<a[^>]*href="([^"]*)"/g)].map((match) => match[1]),
    buttons: [...body.matchAll(/<button[^>]*>([^<]*)</g)].map((match) => match[1]!.trim()),
  };
}

async function runAGamePage(path = "/run-a-game") {
  const data = await runAGame.load(
    routeEvent(runAGame.load, { user: PLAYER, url: `http://localhost${path}` }) as never,
  );
  const { body } = render(RunAGamePage, {
    props: {
      data: { ...(data as object), user: { id: PLAYER, username: PLAYER } } as never,
      form: null,
    },
  });
  return read(body);
}

async function homePage() {
  const data = await home.load(routeEvent(home.load, { user: PLAYER }) as never);
  const { body } = render(HomePage, {
    props: { data: { ...(data as object), user: { id: PLAYER, username: PLAYER } } as never },
  });
  return read(body);
}

function createCampaign() {
  return outcome(() =>
    newCampaign.actions.default!(
      routeEvent(newCampaign.actions.default!, {
        user: PLAYER,
        request: formRequest({ name: "Stormwreck", description: "Dragons & isles" }),
      }) as never,
    ),
  );
}

describe("with billing on", () => {
  beforeEach(() => {
    state.billing = {
      getPrices: async () => {
        if (!state.price) throw new Error("Paddle is down");
        return { subscription: state.price, sponsorMonth: null };
      },
    };
    state.trial = { limit: 3, used: 0, remaining: 3 };
  });

  it("offers the free trial and links straight to a new campaign", async () => {
    const { text, links } = await homePage();
    expect(text).toContain(
      "Want to run a game? Your first 3 sessions with Libby are free, no card needed. See what it costs after that.",
    );
    expect(links).toEqual(["/run-a-game", "/campaigns/new"]);
    expect(text).not.toMatch(NOBODY);
    expect(text).not.toMatch(FEW);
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
    expect(text).not.toMatch(FEW);
    expect(links).toEqual(["/run-a-game"]);
  });

  it("says first session, not first 1 session, for a trial of one", async () => {
    state.trial = { limit: 1, used: 0, remaining: 1 };
    expect((await homePage()).text).toContain(
      "Want to run a game? Your first session with Libby is free, no card needed.",
    );
    expect((await runAGamePage()).text).toContain("Your first session is on Libby.");
    state.trial = { limit: 1, used: 1, remaining: 0 };
    expect((await homePage()).text).toContain("You've used your 1 free session. Subscribe");
  });

  it.each([
    ["the trial", false, { limit: 3, used: 0, remaining: 3 }],
    ["DM access and a used-up trial", true, { limit: 3, used: 3, remaining: 0 }],
    ["DM access and no trial", true, { limit: 0, used: 0, remaining: 0 }],
  ])("creates the campaign for someone with %s", async (_case, hasDmAccess, trial) => {
    state.hasDmAccess = hasDmAccess;
    state.trial = trial;
    expect(await createCampaign()).toMatchObject({
      kind: "redirect",
      location: "/campaigns/new-id/members",
    });
    expect(createCampaignQuery).toHaveBeenCalledOnce();
  });

  // The trial's sessions ran while they were paying, so it reads as used up.
  describe.each([
    ["with the trial used up", { limit: 3, used: 10, remaining: 0 }],
    ["with no trial", { limit: 0, used: 10, remaining: 0 }],
  ])("after a subscription ended, %s", (_case, trial) => {
    beforeEach(() => {
      state.subscriptionStatus = "canceled";
      state.trial = trial;
    });

    it("says so on the home page and links to the account page's Renew", async () => {
      const { text, links } = await homePage();
      expect(text).toContain(
        "Want to run a game? Your Libby subscription has ended. Renew and Libby will keep the record while you keep the table.",
      );
      expect(text).not.toMatch(/free session|Subscribe/);
      expect(text).not.toMatch(NOBODY);
      expect(links).toEqual(["/account"]);
    });

    it("says so on Run a game, with a Renew button", async () => {
      const { text, buttons } = await runAGamePage("/run-a-game?from=new-campaign");
      expect(text).toContain(
        "Libby can't start a campaign for you yet: your subscription has ended.",
      );
      expect(text).toContain(
        "Your Libby subscription has ended. Renew and Libby picks up right where you left off; everything she recorded is still on the shelf.",
      );
      expect(text).not.toMatch(/free session|no subscription/);
      expect(text).not.toMatch(NOBODY);
      expect(buttons).toEqual(["Renew"]);
      expect((await runAGamePage()).text).not.toContain("can't start a campaign");
    });

    it("says so on the refused new campaign form, which keeps what was typed", async () => {
      const refused = await createCampaign();
      expect(refused).toMatchObject({
        kind: "fail",
        status: 403,
        data: { refusal: { reason: "subscription_ended", action: "renew" }, name: "Stormwreck" },
      });
      const { body } = render(NewCampaignPage, {
        props: {
          data: { trial: null } as never,
          form: (refused as { data: unknown }).data as never,
        },
      });
      const { text, links } = read(body);
      expect(text).toContain(
        "Libby can't start this campaign yet: your subscription has ended. What you typed is still here. Renew in a new tab, then create it.",
      );
      expect(links).toContain("/account");
      expect(links).not.toContain("/run-a-game");
    });
  });

  it("keeps offering the trial sessions left after a subscription ended", async () => {
    state.subscriptionStatus = "canceled";
    state.trial = { limit: 3, used: 1, remaining: 2 };
    const { text, links } = await homePage();
    expect(text).toContain("You have 2 free sessions left with Libby, no card needed.");
    expect(links).toContain("/campaigns/new");
    const offer = await runAGamePage();
    expect(offer.text).toContain("You have 2 free sessions left. Subscribe any time");
    expect(offer.buttons).toEqual(["Subscribe now"]);
    expect(text + offer.text).not.toMatch(/subscription has ended|Renew/);
    expect(await createCampaign()).toMatchObject({ kind: "redirect" });
  });

  it.each([
    ["with the trial used up", { limit: 3, used: 10, remaining: 0 }],
    ["with no trial", { limit: 0, used: 10, remaining: 0 }],
  ])("says credit ran out, and offers to subscribe, %s", async (_case, trial) => {
    state.dmCreditUntil = new Date("2026-01-01");
    state.trial = trial;
    const { text, links } = await homePage();
    expect(text).toContain(
      "Want to run a game? Your Libby credit has run out. Subscribe and Libby will keep the record while you keep the table.",
    );
    expect(links).toEqual(["/run-a-game"]);
    const offer = await runAGamePage("/run-a-game?from=new-campaign");
    expect(offer.text).toContain(
      "Libby can't start a campaign for you yet: your credit has run out.",
    );
    expect(offer.text).toContain(
      "Your Libby credit has run out. Subscribe and Libby picks up right where you left off; everything she recorded is still on the shelf.",
    );
    expect(offer.buttons).toEqual(["Subscribe"]);
    expect(text + offer.text).not.toMatch(/free session|subscription has ended|Renew/);
    expect(await createCampaign()).toMatchObject({
      kind: "fail",
      data: { refusal: { reason: "credit_ended", action: "subscribe" } },
    });
  });

  it("says credit ran out, and offers to renew, when it outlasted the subscription", async () => {
    state.subscriptionStatus = "canceled";
    state.subscriptionRenewsAt = new Date("2026-01-01");
    state.dmCreditUntil = new Date("2026-06-01");
    state.trial = { limit: 3, used: 10, remaining: 0 };
    const { text, links } = await homePage();
    expect(text).toContain(
      "Want to run a game? Your Libby credit has run out. Renew your subscription and Libby will keep the record while you keep the table.",
    );
    expect(links).toEqual(["/account"]);
    const offer = await runAGamePage("/run-a-game?from=new-campaign");
    expect(offer.text).toContain(
      "Libby can't start a campaign for you yet: your credit has run out.",
    );
    expect(offer.text).toContain(
      "Your Libby credit has run out. Renew your subscription and Libby picks up right where you left off; everything she recorded is still on the shelf.",
    );
    expect(offer.buttons).toEqual(["Renew"]);
    const refused = await createCampaign();
    const { body } = render(NewCampaignPage, {
      props: { data: { trial: null } as never, form: (refused as { data: unknown }).data as never },
    });
    const form = read(body);
    expect(form.text).toContain(
      "Libby can't start this campaign yet: your credit has run out. What you typed is still here. Renew in a new tab, then create it.",
    );
    expect(form.links).toContain("/account");
  });

  // "active" covers a subscription cancelled but paid up to its period's end.
  it.each(["past_due", "active", "canceled"] as const)(
    "doesn't call a %s subscription ended while the DM has access",
    async (status) => {
      state.subscriptionStatus = status;
      state.hasDmAccess = true;
      state.trial = { limit: 3, used: 10, remaining: 0 };
      const { text, links } = await homePage();
      const offer = await runAGamePage("/run-a-game?from=new-campaign");
      expect(links).toEqual(["/campaigns/new"]);
      expect(offer.text).toContain("Your table is already open.");
      expect(text + offer.text).not.toMatch(/has ended|Renew|free session/);
      expect(await createCampaign()).toMatchObject({ kind: "redirect" });
    },
  );

  it("still says Subscribe to someone who never did", async () => {
    state.trial = { limit: 3, used: 3, remaining: 0 };
    const { text, buttons } = await runAGamePage();
    expect(text).toContain("You've used your 3 free sessions. Subscribe and Libby picks up");
    expect(buttons).toEqual(["Subscribe"]);
  });

  it("keeps what was typed when access ended before the form was sent", async () => {
    state.trial = { limit: 0, used: 0, remaining: 0 };
    const refused = await createCampaign();
    expect(refused).toEqual({
      kind: "fail",
      status: 403,
      data: {
        refusal: { reason: "not_subscribed", action: "subscribe" },
        name: "Stormwreck",
        description: "Dragons & isles",
      },
    });
    expect(createCampaignQuery).not.toHaveBeenCalled();
    // SvelteKit then loads the page again for the same POST.
    const data = await newCampaign.load(
      routeEvent(newCampaign.load, { user: PLAYER, request: formRequest() }) as never,
    );
    const { body } = render(NewCampaignPage, {
      props: { data: data as never, form: (refused as { data: unknown }).data as never },
    });
    expect(body).toContain('value="Stormwreck"');
    expect(body).toContain("Dragons &amp; isles</textarea>");
    const { text, links } = read(body);
    expect(text).toContain(
      "Libby can't start this campaign yet: you have no subscription, credit or free sessions. What you typed is still here.",
    );
    expect(links).toContain("/run-a-game");
  });

  it("says on Run a game why the new campaign form didn't open", async () => {
    const why =
      "Libby can't start a campaign for you yet: you have no subscription, credit or free sessions.";
    state.trial = { limit: 0, used: 0, remaining: 0 };
    const sent = await outcome(() =>
      newCampaign.load(routeEvent(newCampaign.load, { user: PLAYER }) as never),
    );
    expect(sent).toMatchObject({ kind: "redirect", location: "/run-a-game?from=new-campaign" });
    expect((await runAGamePage("/run-a-game?from=new-campaign")).text).toContain(why);
    expect((await runAGamePage()).text).not.toContain(why);
    // Reloaded after subscribing, it no longer holds.
    state.hasDmAccess = true;
    expect((await runAGamePage("/run-a-game?from=new-campaign")).text).not.toContain(why);
  });

  it("says so when the price can't be loaded", async () => {
    expect((await runAGamePage()).text).toContain("$10 CAD a month");
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    state.price = null;
    const { text } = await runAGamePage();
    expect(text).toContain("Libby couldn't load the price right now. Try again in a minute.");
    expect(text).not.toContain("$");
  });
});

describe("with billing off", () => {
  beforeEach(() => {
    state.billing = null;
    state.trial = { limit: 0, used: 0, remaining: 0 };
  });

  it("says Libby is only taking on a few DMs, with no admin, trial, price or link", async () => {
    const { text, links } = await homePage();
    expect(text).toContain(
      "Want to run a game? Libby is only taking on a few Dungeon Masters for now.",
    );
    expect(text).not.toMatch(/free|subscribe|cost/i);
    expect(text).not.toMatch(NOBODY);
    expect(links).toEqual([]);
  });

  it("says the same to someone whose subscription ended before billing was turned off", async () => {
    state.subscriptionStatus = "canceled";
    const { text, links } = await homePage();
    expect(text).toContain("Libby is only taking on a few Dungeon Masters for now.");
    expect(text).not.toMatch(/subscription|renew/i);
    expect(links).toEqual([]);
    expect(await createCampaign()).toMatchObject({ kind: "error", status: 403 });
  });

  it("says the same when a new campaign is refused", async () => {
    expect(await createCampaign()).toEqual({
      kind: "error",
      status: 403,
      message: "Libby is only taking on a few Dungeon Masters for now.",
    });
  });
});
