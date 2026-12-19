type ValueOf<T extends readonly string[]> = T[number];

export const CAMPAIGN_MEMBER_ROLES = ["dm", "player"] as const;
export type CampaignMemberRole = ValueOf<typeof CAMPAIGN_MEMBER_ROLES>;
export type CampaignAccessRole = CampaignMemberRole | "admin";

export const SUBSCRIPTION_STATUSES = ["none", "active"] as const;
export type SubscriptionStatus = ValueOf<typeof SUBSCRIPTION_STATUSES>;

export const SESSION_STATUSES = [
  "recording",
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
  "transcribing",
  "aggregating",
  "summarizing",
  "recapping",
  "titling",
  "done",
  "failed",
] as const;
export type ProcessingRunStatus = ValueOf<typeof PROCESSING_RUN_STATUSES>;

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

// Why work is paused until an admin fixes the AI settings, rather than
// retried like an outage: no model is set for its job, the transcription model
// cannot transcribe audio (or does not exist), or the transcription provider
// refuses Libby's key. The work continues by itself once the setting is fixed.
export const AI_WAIT_REASONS = [
  "transcription_no_model",
  "transcription_unsupported",
  "transcription_refused",
  "recaps_no_model",
] as const;
export type AiWaitReason = ValueOf<typeof AI_WAIT_REASONS>;

export const RECAP_LINK_STATUSES = ["done", "failed"] as const;
export type RecapLinkStatus = ValueOf<typeof RECAP_LINK_STATUSES>;

// A provider is where Libby sends AI requests. "openai-compatible" covers any
// server with the OpenAI HTTP API (llama-swap, llama.cpp, vLLM, OpenRouter…).
export const AI_PROVIDER_KINDS = ["anthropic", "openai", "openai-compatible"] as const;
export type AiProviderKind = ValueOf<typeof AI_PROVIDER_KINDS>;

// The jobs Libby picks a model for. "recaps" covers every post-session
// language-model step (ledger, recap, title, world update, recap links).
export const AI_JOBS = ["recaps", "chat", "transcription"] as const;
export type AiJob = ValueOf<typeof AI_JOBS>;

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
