import type { CampaignCreation, CampaignDmState, CampaignRefusal } from "@rainbot/db";

// What Discord replies say about a DM's subscription and trial, for /start and
// /link-campaign. WEB_URL is read when
// a message is built (env.ts asserts it at startup), so tests need no env.
function link(path: string): string {
  const base = process.env.WEB_URL?.replace(/\/$/, "");
  return base ? `<${base}${path}>` : "the Libby website";
}

function sessions(count: number): string {
  return `${count} free ${count === 1 ? "session" : "sessions"}`;
}

// How a DM gets going again, and where: "Renew at <…/account>". Someone told
// their credit ran out is told what to renew.
function startAgain({ reason, action }: CampaignRefusal): string {
  if (action === "subscribe") return `Subscribe at ${link("/run-a-game")}`;
  const what = reason === "subscription_ended" ? "Renew" : "Renew your subscription";
  return `${what} at ${link("/account")}`;
}

// Why /start refused: the campaign is paused. Private, so it can speak to
// whoever ran it.
export function pausedReply(
  campaign: { id: string; name: string },
  state: CampaignDmState,
  invokerId: string,
): string {
  const isDm = state.dm?.id === invokerId;
  const { reason, action }: CampaignRefusal = state.pausedFor ?? {
    reason: "not_subscribed",
    action: "subscribe",
  };
  if (isDm) {
    if (reason === "trial_used") {
      return `You've used your ${sessions(state.trial.limit)}, so Libby has paused recording for **${campaign.name}**. Everything she's written down is still on the shelf. Subscribe at ${link("/run-a-game")} and she'll be back at the table.`;
    }
    const why = {
      subscription_ended: "Your Libby subscription has ended",
      credit_ended: "Your Libby credit has run out",
      not_subscribed: "You don't have a Libby subscription",
    }[reason];
    return `${why}, so recording is paused for **${campaign.name}**. Nothing has been deleted. ${startAgain({ reason, action })} and she'll pick up right where you left off.`;
  }
  const dm = state.dm?.username ?? "the DM";
  const until = action === "renew" ? "renews" : "subscribes";
  return `Libby has paused recording for **${campaign.name}** until ${dm} ${until}. Every session and recap is still at ${link(`/campaigns/${campaign.id}`)}.`;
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

// Matches the web home page's line (packages/web/src/routes/+page.svelte).
const FEW_DMS = "Libby is only taking on a few Dungeon Masters for now";

// /link-campaign's reply to someone with nothing to link: how they can run a
// game of their own, matching what the web app would let them do.
export function runYourOwnReply({
  allowed,
  refusal,
  hasDmAccess,
  billingEnabled,
  trial,
}: CampaignCreation): string {
  if (allowed) {
    const create = `To run your own, create one at ${link("/campaigns/new")}, then run this again.`;
    if (hasDmAccess) return create;
    if (trial.used > 0) {
      return `${create} You have ${sessions(trial.remaining)} left with Libby, no card needed.`;
    }
    const first =
      trial.limit === 1
        ? "Your first session with Libby is"
        : `Your first ${trial.limit} sessions with Libby are`;
    return `${create} ${first} free, no card needed.`;
  }
  if (!billingEnabled || !refusal) return `${FEW_DMS}.`;
  const why = {
    subscription_ended: "Your Libby subscription has ended. ",
    credit_ended: "Your Libby credit has run out. ",
    trial_used: `You've used your ${sessions(trial.limit)}. `,
    not_subscribed: "",
  }[refusal.reason];
  const again = startAgain(refusal);
  return `${why}To run a game, ${again[0]!.toLowerCase()}${again.slice(1)} and Libby will keep the record while you keep the table.`;
}

// The same for /link-campaign's picker. Discord caps a choice's name at 100
// characters and shows no links in it; picking it sends the reply above.
export function runYourOwnHint({
  allowed,
  refusal,
  hasDmAccess,
  billingEnabled,
  trial,
}: CampaignCreation): string {
  if (allowed) {
    const create = "create one in the Libby web app";
    return hasDmAccess ? create : `${create}, ${sessions(trial.remaining)} left`;
  }
  if (!billingEnabled || !refusal) return FEW_DMS;
  if (refusal.reason === "not_subscribed") return "subscribe in the Libby web app to run a game";
  const why = {
    subscription_ended: "your subscription has ended",
    credit_ended: "your credit has run out",
    trial_used: "free trial used up",
  }[refusal.reason];
  return `${why}, ${refusal.action} in the Libby web app`;
}
