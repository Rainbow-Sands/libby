import type { CampaignDmState } from "@rainbot/db";
import { billing } from "$lib/server/billing";
import type { CampaignStanding } from "$lib/billing";

export function campaignStanding(
  state: CampaignDmState,
  viewer: { userId: string; isMember: boolean },
): CampaignStanding {
  const dm = state.dm;
  const isDm = dm?.id === viewer.userId;
  return {
    isDm,
    dmName: dm?.username ?? null,
    canRun: state.canRun,
    onTrial: state.onTrial,
    trialRemaining: state.trial.remaining,
    trialLimit: state.trial.limit,
    pausedFor: state.pausedFor && { action: state.pausedFor.action },
    dmPausedFor: isDm ? state.pausedFor : null,
    billingEnabled: !!billing,
    canSponsor: !!billing?.sponsorshipsEnabled && !!dm && !isDm && viewer.isMember,
  };
}
