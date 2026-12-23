import { render } from "svelte/server";
import { expect, it, vi } from "vitest";
import type { CampaignDmState, CampaignRefusal } from "@rainbot/db";
import CampaignStanding from "./CampaignStanding.svelte";

// What a paused campaign's page is given and shows, for its DM and for others.

vi.mock("$lib/server/billing", () => ({ billing: { sponsorshipsEnabled: false } }));
const { campaignStanding } = await import("$lib/server/campaign-standing");

function standingFor(viewer: "dm" | "player", refusal: CampaignRefusal) {
  const state: CampaignDmState = {
    dm: {
      id: "dm",
      username: "Morgan",
      hasDmAccess: false,
      dmFreeAccessSince: null,
      dmCreditUntil: null,
      subscriptionStatus: "none",
      subscriptionRenewsAt: null,
      subscriptionCancelsAtPeriodEnd: false,
      billingSubscriptionId: null,
    },
    trial: { limit: 3, used: 5, remaining: 0 },
    onTrial: false,
    canRun: false,
    pausedFor: refusal,
  };
  return campaignStanding(state, { userId: viewer, isMember: true });
}

function plain(html: string): string {
  return html
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1")
    .trim();
}

function banner(viewer: "dm" | "player", refusal: CampaignRefusal) {
  const { body } = render(CampaignStanding, {
    props: { campaignId: "c-1", standing: standingFor(viewer, refusal) },
  });
  return {
    text: plain(body),
    links: [...body.matchAll(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs)].map((match) => [
      plain(match[2]!),
      match[1],
    ]),
  };
}

it.each([
  ["subscription_ended", "renew", "Your subscription has ended, so Libby", "Renew", "Renew"],
  [
    "credit_ended",
    "renew",
    "Your credit has run out, so Libby",
    "Renew your subscription",
    "Renew",
  ],
  ["credit_ended", "subscribe", "Your credit has run out, so Libby", "Subscribe", "Subscribe"],
  [
    "not_subscribed",
    "subscribe",
    "You don't have a subscription, so Libby",
    "Subscribe",
    "Subscribe",
  ],
  [
    "trial_used",
    "subscribe",
    "You've used your 3 free sessions, so Libby",
    "Subscribe",
    "Subscribe",
  ],
] as const)(
  "tells the DM why it is paused for %s (%s), and links to Run a game",
  (reason, action, why, again, button) => {
    const { text, links } = banner("dm", { reason, action });
    expect(text).toContain(why);
    expect(text).toContain(`. ${again} and she'll`);
    // Run a game takes the payment for both.
    expect(links).toEqual([[button, "/run-a-game"]]);
  },
);

const PLAYER_CASES = [
  ["subscription_ended", "renew", "renews their subscription"],
  ["credit_ended", "renew", "renews their subscription"],
  ["credit_ended", "subscribe", "subscribes"],
  ["not_subscribed", "subscribe", "subscribes"],
  ["trial_used", "subscribe", "subscribes"],
] as const;

it.each(PLAYER_CASES)("tells players what restarts it: %s (%s)", (reason, action, until) => {
  const { text, links } = banner("player", { reason, action });
  expect(text).toContain(`holding off on new recordings until Morgan ${until}. Every session`);
  expect(links).toEqual([]);
});

it.each(PLAYER_CASES)("sends players no billing reason: %s (%s)", (reason, action) => {
  expect(standingFor("player", { reason, action })).toEqual({
    isDm: false,
    dmName: "Morgan",
    canRun: false,
    onTrial: false,
    trialRemaining: 0,
    trialLimit: 3,
    pausedFor: { action },
    dmPausedFor: null,
    billingEnabled: true,
    canSponsor: false,
  });
});
