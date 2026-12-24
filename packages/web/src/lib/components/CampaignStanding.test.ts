import { render } from "svelte/server";
import { expect, it, vi } from "vitest";
import type { CampaignDmState, CampaignRefusal } from "@rainbot/db";
import CampaignStanding from "./CampaignStanding.svelte";

// What the page of a campaign whose recaps wait is given and shows, for its DM and for others.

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

function banner(viewer: "dm" | "player", refusal: CampaignRefusal, keepDays?: number) {
  const { body } = render(CampaignStanding, {
    props: { campaignId: "c-1", keepDays, standing: standingFor(viewer, refusal) },
  });
  return {
    text: plain(body),
    links: [...body.matchAll(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gs)].map((match) => [
      plain(match[2]!),
      match[1],
    ]),
  };
}

it("promises no more than the limit on audio", () => {
  for (const viewer of ["dm", "player"] as const) {
    const { text } = banner(viewer, { reason: "subscription_ended", action: "renew" }, 30);
    expect(text).toContain("keeps the audio for 30 days.");
    expect(text).toContain("the waiting sessions she still has the audio of, oldest first.");
    expect(text).not.toMatch(/safe|every session that's waiting/);
  }
});

it.each([
  ["subscription_ended", "renew", "Your subscription has ended.", "renew your subscription"],
  ["credit_ended", "renew", "Your credit has run out.", "renew your subscription"],
  ["credit_ended", "subscribe", "Your credit has run out.", "subscribe"],
  ["not_subscribed", "subscribe", "You don't have a subscription yet.", "subscribe"],
  ["trial_used", "subscribe", "You've used your 3 free sessions.", "subscribe"],
  ["free_access_ended", "subscribe", "Your free access has ended.", "subscribe"],
  ["credit_revoked", "renew", "Your credit is no longer available.", "renew your subscription"],
] as const)(
  "tells the DM why recaps wait for %s (%s), and links to Run a game",
  (reason, action, why, until) => {
    const { text, links } = banner("dm", { reason, action });
    expect(text).toContain(`${why} Libby still records your sessions`);
    expect(text).toContain(`wait until you ${until}. Then she writes up`);
    // Run a game takes the payment for both.
    expect(links).toEqual([[action === "renew" ? "Renew" : "Subscribe", "/run-a-game"]]);
  },
);

it("gives the DM no reason when Libby doesn't know it", () => {
  const { text } = banner("dm", { reason: null, action: "subscribe" });
  expect(text).toContain("new recaps will wait Libby still records your sessions");
  expect(text).not.toMatch(/free session|null/);
});

const PLAYER_CASES = [
  ["subscription_ended", "renew", "renews their subscription"],
  ["credit_ended", "renew", "renews their subscription"],
  ["credit_ended", "subscribe", "subscribes"],
  ["not_subscribed", "subscribe", "subscribes"],
  ["trial_used", "subscribe", "subscribes"],
] as const;

it.each(PLAYER_CASES)("tells players what ends the wait: %s (%s)", (reason, action, until) => {
  const { text, links } = banner("player", { reason, action });
  expect(text).toContain("Libby still records your sessions");
  expect(text).toContain(`wait until Morgan ${until}. Then she writes up`);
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
