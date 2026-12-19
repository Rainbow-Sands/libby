import type { CampaignDmState } from "@rainbot/db";

// /start's words about the DM's subscription and trial. WEB_URL is read when
// a message is built (env.ts asserts it at startup), so tests need no env.
function link(path: string): string {
  const base = process.env.WEB_URL?.replace(/\/$/, "");
  return base ? `<${base}${path}>` : "the Libby website";
}

function sessions(count: number): string {
  return `${count} free ${count === 1 ? "session" : "sessions"}`;
}

// Why /start refused: the campaign is paused. Private, so it can speak to
// whoever ran it.
export function pausedReply(
  campaign: { id: string; name: string },
  state: CampaignDmState,
  invokerId: string,
): string {
  const isDm = state.dm?.id === invokerId;
  if (isDm && state.pausedFor === "trial_used") {
    return `You've used your ${sessions(state.trial.limit)}, so Libby has paused recording for **${campaign.name}**. Everything she's written down is still on the shelf. Subscribe at ${link("/run-a-game")} and she'll be back at the table.`;
  }
  if (isDm) {
    return `Your Libby subscription has ended, so recording is paused for **${campaign.name}**. Nothing has been deleted. Renew at ${link("/account")} and she'll pick up right where you left off.`;
  }
  const dm = state.dm?.username ?? "the DM";
  return `Libby has paused recording for **${campaign.name}** until ${dm} renews. Every session and recap is still at ${link(`/campaigns/${campaign.id}`)}.`;
}

// Added to the public "started recording" message while the DM is on the
// trial. The state was read before this session started, so it is not counted yet.
export function trialNote(state: CampaignDmState): string | null {
  if (!state.onTrial) return null;
  const left = state.trial.remaining - 1;
  if (left > 0) {
    return `Libby's free trial: ${sessions(left)} left after this one.`;
  }
  return `This is the last session of Libby's free trial. Subscribe at ${link("/run-a-game")} to keep her at the table.`;
}
