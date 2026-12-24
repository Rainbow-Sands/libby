import { render } from "svelte/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { DmAccount } from "@rainbot/db";
import { DM } from "../../test/campaign-access.ts";
import { routeEvent } from "../../test/route.ts";

// What the account page says to a DM without access: that recording is paused
// only when it is, and what ended.

const state = vi.hoisted(() => ({ account: {} as Partial<DmAccount> }));

vi.mock("$lib/server/billing", () => ({
  billing: { getPrices: async () => ({ subscription: null, sponsorMonth: null }) },
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rainbot/db")>()),
  getDmAccount: vi.fn(async () => state.account),
  listDmSponsorships: vi.fn(async () => []),
}));

const { audioLimit } = await import("@rainbot/db");
const accountPage = await import("./+page.server.ts");
const { default: AccountPage } = await import("./+page.svelte");

const PAST = new Date("2026-01-15T12:00:00Z");
const LEFT = { limit: 3, used: 1, remaining: 2 };
const LAST = { limit: 3, used: 2, remaining: 1 };
const USED = { limit: 3, used: 10, remaining: 0 };
const NONE = { limit: 0, used: 10, remaining: 0 };
const ENDED = { subscriptionStatus: "canceled", subscriptionRenewsAt: PAST } as const;
const CREDIT_OUT = { dmCreditUntil: PAST };
const EARLIER = new Date("2025-11-15T12:00:00Z");

beforeEach(() => {
  vi.unstubAllEnvs();
  state.account = {
    userId: DM,
    isAdmin: false,
    dmFreeAccessSince: null,
    dmCreditUntil: null,
    subscriptionStatus: "none",
    subscriptionRenewsAt: null,
    subscriptionCancelsAtPeriodEnd: false,
    billingCustomerId: null,
    billingSubscriptionId: null,
    hasDmAccess: false,
    accessEnded: null,
    dmCampaignCount: 1,
    lastSeenAt: PAST,
  };
});

async function page(account: Partial<DmAccount>) {
  Object.assign(state.account, account);
  const data = await accountPage.load(
    routeEvent(accountPage.load, { user: DM, url: "http://localhost/account" }) as never,
  );
  const props = { data: { ...(data as object), audioKeepDays: audioLimit().days } as never };
  const { body } = render(AccountPage, { props });
  const summary = /<p class="summary[^>]*>(.*?)<\/p>/s.exec(body)![1]!;
  return {
    summary: summary
      .replace(/<!--.*?-->/g, "")
      .replace(/\s+/g, " ")
      .trim(),
    button: /<button[^>]*>([^<]*)</.exec(body)?.[1]?.trim(),
  };
}

const ENDED_WORDS =
  "Your subscription ended on January 15, 2026. Your campaigns are all still on the shelf, and Libby still records new sessions. Their recaps wait until you subscribe again.";
const CREDIT =
  "Your credit ran out on January 15, 2026. Your campaigns are all still on the shelf, and Libby still records new sessions. Their recaps wait until you subscribe.";

it.each([
  ["subscription ended, trial used up", { ...ENDED, trial: USED }, ENDED_WORDS, "Renew"],
  ["subscription ended, no trial", { ...ENDED, trial: NONE }, ENDED_WORDS, "Renew"],
  [
    "subscription ended, trial sessions left",
    { ...ENDED, trial: LEFT },
    "Your subscription ended on January 15, 2026. You still have 2 free sessions left, so Libby can still write recaps. Renew any time and she won't miss a beat.",
    "Renew",
  ],
  [
    "subscription ended, one trial session left",
    { ...ENDED, trial: LAST },
    "Your subscription ended on January 15, 2026. You still have 1 free session left, so Libby can still write recaps. Renew any time and she won't miss a beat.",
    "Renew",
  ],
  ["credit ran out, trial used up", { ...CREDIT_OUT, trial: USED }, CREDIT, "Subscribe"],
  ["credit ran out, no trial", { ...CREDIT_OUT, trial: NONE }, CREDIT, "Subscribe"],
  [
    "credit ran out, trial sessions left",
    { ...CREDIT_OUT, trial: LEFT },
    "You're on Libby's trial: 2 free sessions left of 3.",
    "Subscribe",
  ],
  ["both ended at once", { ...ENDED, ...CREDIT_OUT, trial: USED }, ENDED_WORDS, "Renew"],
  [
    "subscription outlasted credit",
    { ...ENDED, dmCreditUntil: EARLIER, trial: USED },
    ENDED_WORDS,
    "Renew",
  ],
  [
    "credit outlasted the subscription",
    { ...ENDED, subscriptionRenewsAt: EARLIER, ...CREDIT_OUT, trial: USED },
    "Your credit ran out on January 15, 2026. Your campaigns are all still on the shelf, and Libby still records new sessions. Their recaps wait until you subscribe again.",
    "Renew",
  ],
  [
    "trial used up",
    { trial: USED },
    "You've used your 3 free sessions. Libby still records new sessions; subscribe and she'll write up any that are waiting.",
    "Subscribe",
  ],
  [
    "free access ended",
    { accessEnded: { what: "free_access", at: PAST }, trial: USED },
    "Your free access has ended. Libby still records new sessions; subscribe and she'll write up any that are waiting.",
    "Subscribe",
  ],
  [
    "credit taken back, no trial",
    { accessEnded: { what: "credit", at: PAST }, trial: NONE },
    "Your credit is no longer available. Libby still records new sessions; subscribe and she'll write up any that are waiting.",
    "Subscribe",
  ],
  [
    "no longer a site admin",
    { accessEnded: { what: "admin", at: PAST }, trial: USED },
    "Libby still records new sessions; subscribe and she'll write up any that are waiting.",
    "Subscribe",
  ],
] as [string, Partial<DmAccount>, string, string][])(
  "%s",
  async (_case, account, summary, button) => {
    expect(await page(account)).toEqual({ summary, button });
  },
);

it.each([
  [
    { ...ENDED, trial: USED },
    "Your subscription ended on January 15, 2026. Your campaigns are all still on the shelf, and Libby still records new sessions and keeps the audio for 30 days. Subscribe again within 30 days of a session and she'll write its recap too.",
  ],
  [
    { ...CREDIT_OUT, trial: USED },
    "Your credit ran out on January 15, 2026. Your campaigns are all still on the shelf, and Libby still records new sessions and keeps the audio for 30 days. Subscribe within 30 days of a session and she'll write its recap too.",
  ],
  [
    { trial: USED },
    "You've used your 3 free sessions. Libby still records new sessions and keeps the audio for 30 days; subscribe and she'll write up the waiting ones she still has the audio of.",
  ],
] as [Partial<DmAccount>, string][])(
  "says how long audio is kept when there is a limit: %#",
  async (account, summary) => {
    vi.stubEnv("AUDIO_KEEP_DAYS", "30");
    expect((await page(account)).summary).toBe(summary);
  },
);

it("says nothing is paused while a past-due subscription still gives access", async () => {
  const { summary } = await page({
    subscriptionStatus: "past_due",
    hasDmAccess: true,
    trial: USED,
  });
  expect(summary).toMatch(/^Libby couldn't take your last payment\./);
});
