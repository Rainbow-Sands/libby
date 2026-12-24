import {
  audioLimit,
  getCampaignDmState,
  getStoppedSessionWait,
  keepDaysText,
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

// The campaign page, where each person sees what they can do about it. These
// notes are public, so they never name whose subscription ended.
function seeCampaign(campaignId: string): string {
  return `See ${link(`/campaigns/${campaignId}`)}.`;
}

// While a rule on the bucket deletes old audio (AUDIO_KEEP_DAYS), a recap that
// waits is promised only for a subscription that comes in time.
const IN_TIME = "If this campaign has an active subscription by then, she'll";

// What the public "started recording" message adds about billing: that the
// recap waits, while Libby records all the same, or where the trial stands.
export function startNote(campaignId: string, state: CampaignDmState): string | null {
  if (state.canRun) return trialNote(state);
  const { days } = audioLimit();
  const waits =
    days === null
      ? "Libby will record this session as usual. The recap will wait until this campaign has an active subscription."
      : `Libby will record this session as usual and keep the audio for ${keepDaysText(days)}. ${IN_TIME} write the recap.`;
  return `${waits} ${seeCampaign(campaignId)}`;
}

export const RECAP_COMING = "The recap will be posted here when it's ready.";

// The same once recording has stopped, for a session that waits.
export function stoppedWaitNote(campaignId: string): string {
  const { days } = audioLimit();
  const waits =
    days === null
      ? "Libby will keep the recording and post the recap here once this campaign has an active subscription."
      : `Libby will keep the audio for ${keepDaysText(days)}. ${IN_TIME} post the recap here.`;
  return `${waits} ${seeCampaign(campaignId)}`;
}

// The same when some of its audio isn't saved yet.
export function incompleteWaitNote(campaignId: string): string {
  const { days } = audioLimit();
  const waits =
    days === null
      ? "The recap may miss parts, and will be posted here once this campaign has an active subscription."
      : `She keeps saved audio for ${keepDaysText(days)}. ${IN_TIME} post the recap here, but it may miss parts.`;
  return `Libby hasn't been able to save some of the audio yet. She still has it and will keep trying. ${waits} ${seeCampaign(campaignId)}`;
}

// The same when none of it is saved yet.
export function unsavedWaitNote(campaignId: string): string {
  const { days } = audioLimit();
  const waits =
    days === null
      ? "The recap will be posted here once the audio is saved and this campaign has an active subscription."
      : `She keeps saved audio for ${keepDaysText(days)}. ${IN_TIME} post the recap here.`;
  return `Libby hasn't been able to save the audio yet. She still has it and will keep trying. ${waits} ${seeCampaign(campaignId)}`;
}

// Added to the public "started recording" message while the DM is on the
// trial. The state was read before this session started, so it is not counted yet.
function trialNote(state: CampaignDmState): string | null {
  if (!state.onTrial) return null;
  const left = state.trial.remaining - 1;
  if (left > 0) {
    return `Libby's free trial: ${sessions(left)} left after this one.`;
  }
  return `This is the last session of Libby's free trial. Subscribe at ${link("/run-a-game")} to keep the recaps coming.`;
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
      const why =
        refusal.reason &&
        {
          subscription_ended: "Your Libby subscription has ended, so",
          credit_ended: "Your Libby credit has run out, so",
          credit_revoked: "Your credit is no longer available, so",
          free_access_ended: "Your free access has ended, so",
          trial_used: `You've used your ${sessions(trial.limit)}, so`,
          not_subscribed: "You don't have a Libby subscription yet, so",
        }[refusal.reason];
      const { days } = audioLimit();
      const [keeps, written] =
        days === null
          ? ["keep it safe", "write them up"]
          : [
              `keep the audio for ${keepDaysText(days)}`,
              "write up the ones she still has the audio of",
            ];
      return `${create} Libby will record every session and ${keeps}. ${why ? `${why} the` : "The"} recaps will wait. ${startAgain(refusal)} and she'll ${written}.`;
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
async function billingWords<T>(read: () => Promise<T>): Promise<T | null> {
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

// The start notice's line, and whether the session will wait for billing (so
// it has no live transcript to link to).
export async function readStartNote(
  campaignId: string,
): Promise<{ note: string | null; waits: boolean }> {
  const state = await billingWords(() => getCampaignDmState(campaignId));
  return state
    ? { note: startNote(campaignId, state), waits: !state.canRun }
    : { note: null, waits: false };
}

export interface StoppedRecap {
  // It waits for a subscription.
  waits: boolean;
  recapNote: string;
  // The note while some of the audio isn't saved yet.
  incompleteNote: string;
  // The note while none of it is.
  unsavedNote: string;
  noTranscript: boolean;
}

export const RECAP_ON_ITS_WAY: StoppedRecap = {
  waits: false,
  recapNote: RECAP_COMING,
  incompleteNote:
    "The recap will be posted here when it's ready, but it may miss parts. Libby hasn't been able to save some of the audio yet. She still has it and will keep trying.",
  unsavedNote:
    "Libby hasn't been able to save the audio yet. She still has it and will keep trying. The recap has to wait until it's saved.",
  noTranscript: false,
};

// What a stopped recording's message says about its recap, and whether its
// session page has no transcript to link to yet. It asks whether the session
// would wait, not whether it does: the last clips may still be uploading, with
// nothing parked yet. One on the last trial slot goes ahead, and one already
// finished (closed late, after a restart) waits for nothing.
export async function readStopped(sessionId: string): Promise<StoppedRecap> {
  const state = await billingWords(() => getStoppedSessionWait(sessionId));
  if (!state?.waits) return RECAP_ON_ITS_WAY;
  return {
    waits: true,
    recapNote: stoppedWaitNote(state.campaignId),
    incompleteNote: incompleteWaitNote(state.campaignId),
    unsavedNote: unsavedWaitNote(state.campaignId),
    noTranscript: !state.transcribed,
  };
}
