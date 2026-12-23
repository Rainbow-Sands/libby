import {
  getCampaignDmState,
  getSessionProgress,
  type CampaignCreation,
  type CampaignDmState,
  type CampaignRefusal,
} from "@rainbot/db";

// What Discord messages say about a DM's subscription and trial, for /start,
// the recording notice and /link-campaign. WEB_URL is read when a message is
// built (env.ts asserts it at startup), so tests need no env.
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

// "Morgan can renew at <…/account>." These notes are public, so they say only
// what the DM can do, never why (the DM's own business).
function dmCan(state: CampaignDmState): string {
  const renew = state.pausedFor?.action === "renew";
  return `${dmName(state)} can ${renew ? "renew" : "subscribe"} at ${link(renew ? "/account" : "/run-a-game")}.`;
}

function dmName(state: CampaignDmState): string {
  return state.dm?.username ?? "The DM";
}

// What the public "started recording" message adds about billing: that the
// recap waits, while Libby records all the same, or where the trial stands.
export function startNote(state: CampaignDmState): string | null {
  if (state.canRun) return trialNote(state);
  return `The audio is safe with Libby. The recap will wait until ${dmName(state)}'s subscription is active. ${dmCan(state)}`;
}

export const RECAP_COMING = "The recap will be posted here when it's ready.";

// The same once recording has stopped, for a session that waits.
export function stoppedWaitNote(state: CampaignDmState): string {
  return `The audio is safe with Libby. She'll post the recap here once ${dmName(state)}'s subscription is active. ${dmCan(state)}`;
}

// Added to the public "started recording" message while the DM is on the
// trial. The state was read before this session started, so it is not counted yet.
function trialNote(state: CampaignDmState): string | null {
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
  trial,
}: CampaignCreation): string {
  if (allowed) {
    const create = `To run your own, create one at ${link("/campaigns/new")}, then run this again.`;
    if (refusal) {
      const why = {
        subscription_ended: "Your Libby subscription has ended, so",
        credit_ended: "Your Libby credit has run out, so",
        trial_used: `You've used your ${sessions(trial.limit)}, so`,
        not_subscribed: "You don't have a Libby subscription yet, so",
      }[refusal.reason];
      return `${create} Libby will record every session and keep it safe. ${why} the recaps will wait. ${startAgain(refusal)} and she'll write them up.`;
    }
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
  return `${FEW_DMS}.`;
}

// The same for /link-campaign's picker. Discord caps a choice's name at 100
// characters and shows no links in it; picking it sends the reply above.
export function runYourOwnHint({ allowed, refusal, hasDmAccess, trial }: CampaignCreation): string {
  if (!allowed) return FEW_DMS;
  const create = "create one in the Libby web app";
  return hasDmAccess || refusal ? create : `${create}, ${sessions(trial.remaining)} left`;
}

// How long a Discord message waits for what it says about billing.
const BILLING_NOTE_TIMEOUT_MS = 3000;

// Billing only ever adds words to a message. When it can't be read, or takes
// too long, the message goes out without them: never rejects, and nothing
// about recording may depend on the answer.
async function billingWords(read: () => Promise<string | null>): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), BILLING_NOTE_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    console.error("[billing] could not read billing for a recording message:", error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function readStartNote(campaignId: string): Promise<string | null> {
  return billingWords(async () => startNote(await getCampaignDmState(campaignId)));
}

// What a stopped recording's message says about its recap.
export async function readStoppedNote(campaignId: string, sessionId: string): Promise<string> {
  const waits = await billingWords(async () => {
    const [progress, state] = await Promise.all([
      getSessionProgress(sessionId),
      getCampaignDmState(campaignId),
    ]);
    // The session's own state: one on the last trial slot goes ahead.
    return progress?.waitingFor === "billing" ? stoppedWaitNote(state) : null;
  });
  return waits ?? RECAP_COMING;
}
