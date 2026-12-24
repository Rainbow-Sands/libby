type ValueOf<T extends readonly string[]> = T[number];

export const CAMPAIGN_MEMBER_ROLES = ["dm", "player"] as const;
export type CampaignMemberRole = ValueOf<typeof CAMPAIGN_MEMBER_ROLES>;
export type CampaignAccessRole = CampaignMemberRole | "admin";

// Who may start and stop recording a campaign in Discord: any campaign member
// (the DM and the players) or only the DM. Site admins always can.
export const RECORDING_CONTROLS = ["members", "dm"] as const;
export type RecordingControl = ValueOf<typeof RECORDING_CONTROLS>;

// A user's DM subscription as the billing provider last reported it. `none`
// means they never subscribed (or never finished checkout); `canceled` covers
// every way a subscription ends. Admin grants and sponsored credit live in
// their own columns, so a webhook never overwrites them.
export const SUBSCRIPTION_STATUSES = [
  "none",
  "active",
  "trialing",
  "past_due",
  "canceled",
] as const;
export type SubscriptionStatus = ValueOf<typeof SUBSCRIPTION_STATUSES>;
// Statuses that let someone run games. past_due keeps access while the
// provider retries the payment; it lapses when the provider gives up.
export const DM_SUBSCRIPTION_STATUSES = [
  "active",
  "trialing",
  "past_due",
] as const satisfies readonly SubscriptionStatus[];

// What let Libby run AI on a session: the DM's access (subscription, credit,
// free access or admin, or billing being off), or a free trial session.
export const BILLING_BASES = ["access", "trial"] as const;
export type BillingBasis = ValueOf<typeof BILLING_BASES>;

// A campaign's AI work outside its sessions' runs that can wait for billing.
export const CAMPAIGN_BILLING_WORK = ["world", "links", "backfill"] as const;
export type CampaignBillingWork = ValueOf<typeof CAMPAIGN_BILLING_WORK>;

// Work for a whole campaign that no session shows as stopped when its job gave
// up (stopped-work.ts). The world chain isn't here: it is listed by the
// session it stopped at (listStuckWorldUpdates).
export const STOPPABLE_CAMPAIGN_WORK = ["links", "backfill"] as const;
export type StoppableCampaignWork = ValueOf<typeof STOPPABLE_CAMPAIGN_WORK>;

// dm_access_grants rows: months of credit, indefinite free access, and taking
// either away. Admins do all four; sponsors only add credit.
export const DM_GRANT_ACTIONS = [
  "credit",
  "revoke_credit",
  "free_access",
  "revoke_free_access",
] as const;
export type DmGrantAction = ValueOf<typeof DM_GRANT_ACTIONS>;
export const DM_GRANT_SOURCES = ["admin", "sponsor", "grandfathered"] as const;
export type DmGrantSource = ValueOf<typeof DM_GRANT_SOURCES>;

// Site admin changes kept in admin_role_changes. `env` is ADMIN_DISCORD_IDS at
// a Discord sign-in, `dev_sign_in` the dev sign-in's admin box, and
// `admin_page` a site admin on the Members page.
export const ADMIN_ROLE_ACTIONS = ["grant", "revoke"] as const;
export type AdminRoleAction = ValueOf<typeof ADMIN_ROLE_ACTIONS>;
export const ADMIN_ROLE_SOURCES = ["env", "dev_sign_in", "admin_page"] as const;
export type AdminRoleSource = ValueOf<typeof ADMIN_ROLE_SOURCES>;

export const SESSION_STATUSES = [
  "recording",
  // A single room recording waiting for its speakers to be found.
  "detecting",
  "closing",
  "transcribing",
  "summarizing",
  "done",
  "failed",
] as const;
export type SessionStatus = ValueOf<typeof SESSION_STATUSES>;

export const RECOVERABLE_SESSION_STATUSES = [
  "recording",
  "closing",
] as const satisfies readonly SessionStatus[];
export type RecoverableSessionStatus = ValueOf<typeof RECOVERABLE_SESSION_STATUSES>;

export const PROCESSING_RUN_KINDS = ["recording", "inference", "retranscription"] as const;
export type ProcessingRunKind = ValueOf<typeof PROCESSING_RUN_KINDS>;

export const PROCESSING_RUN_STATUSES = [
  "recording",
  "detecting",
  "transcribing",
  "aggregating",
  "summarizing",
  "recapping",
  "titling",
  "done",
  "failed",
] as const;
export type ProcessingRunStatus = ValueOf<typeof PROCESSING_RUN_STATUSES>;

// discord: the bot recorded one clip per voice activation. tracks: uploaded
// files, one per speaker. room: one uploaded recording of the whole table,
// split by speaker detection.
export const SESSION_SOURCES = ["discord", "tracks", "room"] as const;
export type SessionSource = ValueOf<typeof SESSION_SOURCES>;

// What the admin failures page lists: a failed session, a finished session
// whose transcript has gaps, a run that stopped making progress, and a
// finished session that new names in Who's who never reached.
export const SESSION_PROBLEM_KINDS = ["failed", "partial", "stuck", "names"] as const;
export type SessionProblemKind = ValueOf<typeof SESSION_PROBLEM_KINDS>;

export const NOTIFICATION_STATUSES = ["pending", "completed", "failed"] as const;
export type NotificationStatus = ValueOf<typeof NOTIFICATION_STATUSES>;

export const AUDIO_STATUSES = ["recording", "ready", "failed", "discarded"] as const;
export type AudioStatus = ValueOf<typeof AUDIO_STATUSES>;

export const TRANSCRIPTION_STATUSES = ["pending", "processing", "completed", "failed"] as const;
export type TranscriptionStatus = ValueOf<typeof TRANSCRIPTION_STATUSES>;

// "pending" holds a failed attempt that will be retried; "skipped" marks a
// session with no ledger to read.
export const WORLD_UPDATE_STATUSES = ["pending", "done", "skipped", "failed"] as const;
export type WorldUpdateStatus = ValueOf<typeof WORLD_UPDATE_STATUSES>;

// The services that read AUDIO_KEEP_DAYS.
export const LIBBY_SERVICES = ["web", "worker", "discord"] as const;
export type LibbyService = (typeof LIBBY_SERVICES)[number];

// Why work is paused rather than retried. The settings reasons wait until an
// admin fixes the AI settings: no model is set for its job, the transcription
// (or speaker detection) model cannot do that job (or does not exist), or its
// provider refuses Libby's key. The unreachable reasons wait out an outage of
// the provider (see ai_outages). The busy reasons wait out a provider that
// keeps answering 429 Too Many Requests (see ai_busy_providers). Either way
// the work continues by itself.
export const AI_SETTINGS_WAIT_REASONS = [
  "transcription_no_model",
  "transcription_unsupported",
  "transcription_refused",
  "recaps_no_model",
  "diarization_no_model",
  "diarization_unsupported",
  "diarization_refused",
] as const;
export const AI_OUTAGE_WAIT_REASONS = [
  "transcription_unreachable",
  "recaps_unreachable",
  "diarization_unreachable",
] as const;
export const AI_BUSY_WAIT_REASONS = [
  "transcription_busy",
  "recaps_busy",
  "diarization_busy",
] as const;
export const AI_WAIT_REASONS = [
  ...AI_SETTINGS_WAIT_REASONS,
  ...AI_OUTAGE_WAIT_REASONS,
  ...AI_BUSY_WAIT_REASONS,
] as const;
export type AiWaitReason = ValueOf<typeof AI_WAIT_REASONS>;
// Work that can't reach the object storage waits it out too (storage-outages.ts).
export const STORAGE_WAIT_REASON = "storage_unreachable";
// How a run, a clip or a world update stores that Libby stopped waiting for the
// storage (the worker's storageGaveUpMessage): how long follows, then a comma.
export const STORAGE_GAVE_UP_PREFIX =
  "Libby couldn't get to her stored recordings and transcripts for ";
// Storage may still answer reads when it takes no writes (a full disk).
export const STORAGE_OPERATIONS = ["read", "write"] as const;
export type StorageOperation = ValueOf<typeof STORAGE_OPERATIONS>;

// Trouble of the bot itself, for the failures page (recorder-problems.ts).
export const RECORDER_PROBLEM_KINDS = ["recordings-folder"] as const;
export type RecorderProblemKind = ValueOf<typeof RECORDER_PROBLEM_KINDS>;
// "none": no folder takes files, so nothing can be recorded. "none-waiting": the same, while
// the fallback folder holds audio that isn't uploaded. "fallback": she
// records in the fallback folder. "waiting": RECORDINGS_DIR works again, but the
// fallback folder still holds such audio. "unread": it works again, but whether the fallback
// folder does can't be read.
export const RECORDER_PROBLEM_STATES = [
  "none",
  "none-waiting",
  "fallback",
  "waiting",
  "unread",
] as const;
export type RecorderProblemState = ValueOf<typeof RECORDER_PROBLEM_STATES>;
// Everything a run or a world update is held for (its waiting_for).
export const HOLD_REASONS = [...AI_WAIT_REASONS, STORAGE_WAIT_REASON] as const;
export type HoldReason = ValueOf<typeof HOLD_REASONS>;
export type AiOutageWaitReason = ValueOf<typeof AI_OUTAGE_WAIT_REASONS>;
export type AiBusyWaitReason = ValueOf<typeof AI_BUSY_WAIT_REASONS>;
// Work held for its provider rather than for the settings: unreachable or busy.
export type AiProviderWaitReason = AiOutageWaitReason | AiBusyWaitReason;

// Why a session waits, for the pages players and DMs see: a hold, or
// billing. "billing" waits for the DM's billing to be active; with
// "billing_queued" it is, and Libby starts the session when its turn comes,
// oldest first.
export type SessionWaitReason = HoldReason | "billing" | "billing_queued";

export function isBillingWait(
  reason: SessionWaitReason | null,
): reason is "billing" | "billing_queued" {
  return reason === "billing" || reason === "billing_queued";
}

export function isAiOutageWait(reason: SessionWaitReason | null): reason is AiOutageWaitReason {
  return (AI_OUTAGE_WAIT_REASONS as readonly string[]).includes(reason ?? "");
}

export function isAiBusyWait(reason: SessionWaitReason | null): reason is AiBusyWaitReason {
  return (AI_BUSY_WAIT_REASONS as readonly string[]).includes(reason ?? "");
}

// "rebased": links worked out for an older text that still hold in the
// current one, shown until the current text is linked.
export const RECAP_LINK_STATUSES = ["done", "failed", "rebased"] as const;
export type RecapLinkStatus = ValueOf<typeof RECAP_LINK_STATUSES>;

// A provider is where Libby sends AI requests. "openai-compatible" covers any
// server with the OpenAI HTTP API (llama-swap, llama.cpp, vLLM, OpenRouter…).
export const AI_PROVIDER_KINDS = ["anthropic", "openai", "openai-compatible"] as const;
export type AiProviderKind = ValueOf<typeof AI_PROVIDER_KINDS>;

// The jobs Libby picks a model for. "recaps" covers every post-session
// language-model step (ledger, recap, title, world update, recap links).
// "diarization" finds who spoke when in a single-microphone upload, and the
// optional "speaker_embedding" turns a voice into a vector so Who's who can
// recognise a member from earlier sessions.
export const AI_JOBS = [
  "recaps",
  "chat",
  "transcription",
  "diarization",
  "speaker_embedding",
] as const;
export type AiJob = ValueOf<typeof AI_JOBS>;

// The jobs whose work Libby holds for an outage or a busy provider. Each has
// its own outage and busy rows per provider (ai_outages, ai_busy_providers),
// since each asks a different endpoint: one being down or busy says nothing
// about another. Ask Libby is not held, and voice memory (speaker_embedding)
// waits within speaker detection's ("diarization") turn.
export const AI_HELD_JOBS = ["transcription", "recaps", "diarization"] as const;
export type AiHeldJob = ValueOf<typeof AI_HELD_JOBS>;

// The job a wait for its provider holds.
export function aiHeldJob(reason: AiProviderWaitReason): AiHeldJob {
  switch (reason) {
    case "transcription_unreachable":
    case "transcription_busy":
      return "transcription";
    case "recaps_unreachable":
    case "recaps_busy":
      return "recaps";
    case "diarization_unreachable":
    case "diarization_busy":
      return "diarization";
    default: {
      // A new provider wait reason must name its job here.
      const unhandled: never = reason;
      throw new Error(`No held job for wait reason ${String(unhandled)}`);
    }
  }
}

export const AI_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type AiReasoningEffort = ValueOf<typeof AI_REASONING_EFFORTS>;
