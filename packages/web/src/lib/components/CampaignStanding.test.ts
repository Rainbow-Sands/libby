import { render } from "svelte/server";
import { expect, it } from "vitest";
import type { CampaignRefusal } from "@rainbot/db";
import CampaignStanding from "./CampaignStanding.svelte";

function banner(pausedFor: CampaignRefusal, isDm: boolean) {
  const { body } = render(CampaignStanding, {
    props: {
      campaignId: "c-1",
      standing: {
        isDm,
        dmName: "Morgan",
        canRun: false,
        onTrial: false,
        trialRemaining: 0,
        trialLimit: 3,
        pausedFor,
        billingEnabled: true,
        canSponsor: false,
      },
    },
  });
  return body
    .replace(/<!--.*?-->/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1")
    .trim();
}

it.each([
  ["subscription_ended", "Your subscription has ended, so Libby", "Renew"],
  ["credit_ended", "Your credit has run out, so Libby", "Subscribe"],
  ["not_subscribed", "You don't have a subscription, so Libby", "Subscribe"],
  ["trial_used", "You've used your 3 free sessions, so Libby", "Subscribe"],
] as const)("tells the DM why it is paused for %s", (pausedFor, why, action) => {
  const text = banner(pausedFor, true);
  expect(text).toContain(why);
  expect(text).toContain(`${action} and she'll`);
  expect(text.endsWith(` ${action}`)).toBe(true);
});

it.each([
  ["subscription_ended", "renews their subscription"],
  ["credit_ended", "subscribes"],
  ["not_subscribed", "subscribes"],
  ["trial_used", "subscribes"],
] as const)("tells players what restarts it when paused for %s", (pausedFor, until) => {
  expect(banner(pausedFor, false)).toContain(
    `holding off on new recordings until Morgan ${until}. Every session`,
  );
});
