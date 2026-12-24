import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  unique,
} from "drizzle-orm/pg-core";
import { sql, type SQLWrapper } from "drizzle-orm";
import { SESSION_ARTIFACT_KINDS, type SessionArtifactKind } from "./artifacts.ts";
import {
  ADMIN_ROLE_ACTIONS,
  ADMIN_ROLE_SOURCES,
  AI_JOBS,
  AI_PROVIDER_KINDS,
  AI_REASONING_EFFORTS,
  HOLD_REASONS,
  LIBBY_SERVICES,
  RECORDER_PROBLEM_KINDS,
  RECORDER_PROBLEM_STATES,
  STORAGE_OPERATIONS,
  AUDIO_STATUSES,
  BILLING_BASES,
  CAMPAIGN_BILLING_WORK,
  STOPPABLE_CAMPAIGN_WORK,
  WORLD_UPDATE_STATUSES,
  RECAP_LINK_STATUSES,
  CAMPAIGN_MEMBER_ROLES,
  RECORDING_CONTROLS,
  DM_GRANT_ACTIONS,
  DM_GRANT_SOURCES,
  NOTIFICATION_STATUSES,
  PROCESSING_RUN_KINDS,
  PROCESSING_RUN_STATUSES,
  SESSION_SOURCES,
  SESSION_PROBLEM_KINDS,
  SESSION_STATUSES,
  SUBSCRIPTION_STATUSES,
  TRANSCRIPTION_STATUSES,
  type AdminRoleAction,
  type AdminRoleSource,
  AI_HELD_JOBS,
  type AiHeldJob,
  type AiJob,
  type AiProviderKind,
  type AiReasoningEffort,
  type HoldReason,
  type LibbyService,
  type RecorderProblemKind,
  type RecorderProblemState,
  type StorageOperation,
  type AudioStatus,
  type BillingBasis,
  type CampaignBillingWork,
  type StoppableCampaignWork,
  type CampaignMemberRole,
  type RecordingControl,
  type DmGrantAction,
  type DmGrantSource,
  type NotificationStatus,
  type ProcessingRunKind,
  type ProcessingRunStatus,
  type SessionSource,
  type SessionProblemKind,
  type SessionStatus,
  type SubscriptionStatus,
  type TranscriptionStatus,
  type WorldUpdateStatus,
  type RecapLinkStatus,
} from "./domain.ts";
import type { KeptAnswer } from "./kept-answers.ts";
import type { SessionRecap } from "./session-notes.ts";
import type { TranscriptSegment } from "./transcript.ts";
import type { WorldEditSnapshot } from "./world-edit-store.ts";
import type { WorldEdit, WorldEditChange, WorldEditPageRecord } from "./world-edits.ts";
import type { AskLibbyMessage } from "./ask-libby-conversations.ts";
import type { MentionSentence } from "./world-links.ts";
import {
  WORLD_PAGE_KINDS,
  type StoredWorldPageChange,
  type WorldMoment,
  type WorldPageBefore,
  type WorldPageContent,
  type WorldPageKind,
  type WorldUpdateReport,
} from "./world.ts";

function oneOf(column: SQLWrapper, values: readonly string[]) {
  const literals = values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
  return sql`${column} in (${sql.raw(literals)})`;
}

export const guilds = pgTable("guilds", {
  id: varchar("id", { length: 20 }).primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// Libby runs AI for a user's campaigns (transcripts, recaps, the world, Ask
// Libby) when any of these holds (hasDmAccess in users.ts is the one rule).
// Recording, uploading and, with billing on, creating campaigns need none:
// - they are an admin;
// - an admin gave them free access (`dmFreeAccessSince`);
// - they have credit (`dmCreditUntil` in the future): months an admin gave
//   them or a player sponsored, recorded in `dm_access_grants`;
// - their subscription status is one of DM_SUBSCRIPTION_STATUSES.
// A user with none of them may still be on the session trial (DM_TRIAL_SESSIONS).
// Only billing webhooks and checkout returns write the subscription columns,
// mirroring the billing provider (Paddle); they stay empty without billing.
export const users = pgTable(
  "users",
  {
    id: varchar("id", { length: 20 }).primaryKey(),
    username: varchar("username", { length: 100 }).notNull(),
    isAdmin: boolean("is_admin").notNull().default(false),
    subscriptionStatus: varchar("subscription_status", { length: 20 })
      .$type<SubscriptionStatus>()
      .notNull()
      .default("none"),
    dmFreeAccessSince: timestamp("dm_free_access_since", { withTimezone: true }),
    dmCreditUntil: timestamp("dm_credit_until", { withTimezone: true }),
    // Trial sessions the DM has deleted: deleting one doesn't give its slot
    // back, so it is counted here once its row is gone (failed sessions
    // never counted).
    dmTrialSessionsDeleted: integer("dm_trial_sessions_deleted").default(0).notNull(),
    billingCustomerId: varchar("billing_customer_id", { length: 255 }),
    billingSubscriptionId: varchar("billing_subscription_id", { length: 255 }),
    // The end of the paid (or credit-deferred) period: the next renewal, or
    // the last day when the subscription is set to cancel or has ended.
    subscriptionRenewsAt: timestamp("subscription_renews_at", { withTimezone: true }),
    subscriptionCancelsAtPeriodEnd: boolean("subscription_cancels_at_period_end")
      .notNull()
      .default(false),
    // When the provider state written here was fetched; an older fetch never
    // overwrites a newer one.
    subscriptionSyncedAt: timestamp("subscription_synced_at", { withTimezone: true }),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    check("users_subscription_status_check", oneOf(t.subscriptionStatus, SUBSCRIPTION_STATUSES)),
    uniqueIndex("users_billing_customer_id_idx").on(t.billingCustomerId),
  ],
);

// Every time someone became or stopped being a site admin: whom, who did it
// (null for a sign-in), what, where from, and when. Rows are only ever added.
export const adminRoleChanges = pgTable(
  "admin_role_changes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: varchar("user_id", { length: 20 })
      .notNull()
      .references(() => users.id),
    actorUserId: varchar("actor_user_id", { length: 20 }).references(() => users.id),
    action: varchar("action", { length: 10 }).$type<AdminRoleAction>().notNull(),
    source: varchar("source", { length: 20 }).$type<AdminRoleSource>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("admin_role_changes_created_idx").on(t.createdAt),
    check("admin_role_changes_action_check", oneOf(t.action, ADMIN_ROLE_ACTIONS)),
    check("admin_role_changes_source_check", oneOf(t.source, ADMIN_ROLE_SOURCES)),
  ],
);

// The audit trail of DM access given and taken away: admin grants and
// revocations, and months players sponsored. `creditUntil` is the user's
// credit date after the row was applied. A sponsored row carries the checkout
// it came from, which is unique so a redelivered webhook applies it once.
export const dmAccessGrants = pgTable(
  "dm_access_grants",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: varchar("user_id", { length: 20 })
      .references(() => users.id)
      .notNull(),
    action: varchar("action", { length: 20 }).$type<DmGrantAction>().notNull(),
    source: varchar("source", { length: 20 }).$type<DmGrantSource>().notNull(),
    months: integer("months"),
    actorUserId: varchar("actor_user_id", { length: 20 }).references(() => users.id),
    campaignId: uuid("campaign_id").references(() => campaigns.id),
    checkoutId: varchar("checkout_id", { length: 255 }),
    creditUntil: timestamp("credit_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index("dm_access_grants_user_idx").on(t.userId, t.createdAt),
    uniqueIndex("dm_access_grants_checkout_idx").on(t.checkoutId),
    check("dm_access_grants_action_check", oneOf(t.action, DM_GRANT_ACTIONS)),
    check("dm_access_grants_source_check", oneOf(t.source, DM_GRANT_SOURCES)),
  ],
);

// Billing webhook deliveries, by the provider's event id. A redelivered event
// is acknowledged without being handled again once `processedAt` is set.
// Handling re-reads state from the provider and grants are keyed by checkout,
// so repeating it would be safe anyway; this keeps repeats cheap and leaves a
// trail.
export const billingEvents = pgTable("billing_events", {
  id: varchar("id", { length: 255 }).primaryKey(),
  type: varchar("type", { length: 100 }).notNull(),
  customerId: varchar("customer_id", { length: 255 }),
  receivedAt: timestamp("received_at", { withTimezone: true }).defaultNow().notNull(),
  processedAt: timestamp("processed_at", { withTimezone: true }),
});

// guildId is null until the DM runs /link-campaign in a Discord server.
// inviteCode is the secret in the campaign's join link; null turns joining off.
export const campaigns = pgTable(
  "campaigns",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    guildId: varchar("guild_id", { length: 20 }).references(() => guilds.id),
    name: varchar("name", { length: 200 }).notNull(),
    description: text("description"),
    inviteCode: varchar("invite_code", { length: 32 }),
    // Who may start and stop recording in Discord (see RECORDING_CONTROLS).
    recordingControl: varchar("recording_control", { length: 10 })
      .$type<RecordingControl>()
      .notNull()
      .default("members"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("campaigns_invite_code_idx").on(t.inviteCode),
    check("campaigns_recording_control_check", oneOf(t.recordingControl, RECORDING_CONTROLS)),
  ],
);

// characterName is the player's character (null for the DM).
export const campaignMembers = pgTable(
  "campaign_members",
  {
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    userId: varchar("user_id", { length: 20 })
      .references(() => users.id)
      .notNull(),
    role: varchar("role", { length: 10 }).$type<CampaignMemberRole>().notNull().default("player"),
    characterName: text("character_name"),
    // Recap duty goes to the rotation member who recapped least recently.
    recapRotation: boolean("recap_rotation").notNull().default(true),
    lastRecappedAt: timestamp("last_recapped_at", { withTimezone: true }),
    joinedAt: timestamp("joined_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.campaignId, t.userId] }),
    check("campaign_members_role_check", oneOf(t.role, CAMPAIGN_MEMBER_ROLES)),
  ],
);

// One reminder configuration per campaign. /reminder records the channel; the
// web app sets the weekly schedule (a wall-clock time in an IANA time zone).
// nextSessionAt is the next occurrence whose reminder has not been sent; the
// bot advances it when it claims a reminder.
//
// recapUserId is on recap duty for the session at recapSessionAt.
// recapPreviousAt is that member's lastRecappedAt before they were assigned, so
// a skip can restore it; recapSkippedUserIds are excluded for that session.
export const campaignReminders = pgTable(
  "campaign_reminders",
  {
    campaignId: uuid("campaign_id")
      .primaryKey()
      .references(() => campaigns.id, { onDelete: "cascade" }),
    channelId: varchar("channel_id", { length: 20 }).notNull(),
    channelName: varchar("channel_name", { length: 100 }),
    dayOfWeek: integer("day_of_week"),
    minuteOfDay: integer("minute_of_day"),
    timeZone: text("time_zone"),
    nextSessionAt: timestamp("next_session_at", { withTimezone: true }),
    recapUserId: varchar("recap_user_id", { length: 20 }).references(() => users.id),
    recapSessionAt: timestamp("recap_session_at", { withTimezone: true }),
    recapPreviousAt: timestamp("recap_previous_at", { withTimezone: true }),
    recapSkippedUserIds: jsonb("recap_skipped_user_ids").$type<string[]>().notNull().default([]),
    // The session whose reminder was posted last, stored once Discord took it.
    postedSessionAt: timestamp("posted_session_at", { withTimezone: true }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("campaign_reminders_next_session_idx").on(t.nextSessionAt),
    check("campaign_reminders_day_of_week_check", sql`${t.dayOfWeek} between 0 and 6`),
    check("campaign_reminders_minute_of_day_check", sql`${t.minuteOfDay} between 0 and 1439`),
    check(
      "campaign_reminders_schedule_check",
      sql`(${t.dayOfWeek} is null) = (${t.minuteOfDay} is null)
        and (${t.dayOfWeek} is null) = (${t.timeZone} is null)
        and (${t.dayOfWeek} is null) = (${t.nextSessionAt} is null)`,
    ),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: varchar("id", { length: 30 }).primaryKey(),
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    guildId: varchar("guild_id", { length: 20 }),
    title: text("title"),
    channelId: varchar("channel_id", { length: 20 }).notNull(),
    sessionDir: text("session_dir").notNull(),
    // Which disk the bot recorded it on (clip-folder.ts), so that another one
    // in its place, or an empty mount point, isn't taken for it. Null when that
    // isn't known, as for sessions from before it was kept.
    recordingsDisk: varchar("recordings_disk", { length: 36 }),
    activeRunId: uuid("active_run_id"),
    status: varchar("status", { length: 20 }).$type<SessionStatus>().notNull().default("recording"),
    // Markdown rendering of recapSections, or a free-form recap from before
    // recaps were sectioned.
    recap: text("recap"),
    recapSections: jsonb("recap_sections").$type<SessionRecap>(),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    endedAt: timestamp("ended_at"),
    // When an admin stopped a recording the bot had lost (stopLostRecording).
    // endedAt is then when its last clip ended, which may be long before.
    // Clips the bot still holds from before this moment are kept.
    recordingStoppedAt: timestamp("recording_stopped_at", { withTimezone: true }),
    source: varchar("source", { length: 20 }).$type<SessionSource>().notNull().default("discord"),
    // A room recording's original upload, and how many people the uploader
    // said were talking.
    recordingObjectKey: text("recording_object_key"),
    expectedSpeakers: integer("expected_speakers"),
    // Set once someone confirms who each detected speaker is. A room
    // recording waits for it before its transcript is aggregated.
    speakersConfirmedAt: timestamp("speakers_confirmed_at", { withTimezone: true }),
    // The Discord bot's last sign of life for a recording it holds: set about
    // once a minute while it is in voice (recordRecordingHeartbeat). With the
    // clips it registers, it tells a long recording from a lost one
    // (stalledRecordingSql). Null until the first beat.
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }),
    // What let Libby run AI on this session (claimInference): the DM's access,
    // or one of their free trial sessions. Null until she first does, so a
    // session that is only recorded, waiting for billing, uses nothing up.
    billingBasis: varchar("billing_basis", { length: 10 }).$type<BillingBasis>(),
    // Since when the bot holds the recording but hears nothing: it lost its
    // voice connection and is trying to rejoin. Null while it records. Only
    // means something while the session is recording.
    voiceLostAt: timestamp("voice_lost_at", { withTimezone: true }),
    // When the channel was told that this session's audio won't be kept much
    // longer while it waits for billing (audio-reminders.ts).
    audioRemindedAt: timestamp("audio_reminded_at", { withTimezone: true }),
  },
  (t) => [
    index("sessions_guild_status_idx").on(t.guildId, t.status),
    index("sessions_active_run_idx").on(t.activeRunId),
    // A session's number is its place in its campaign, oldest first, counted
    // per row on the admin failures page and the campaign pages, and the
    // world chain looks for earlier sessions of a campaign the same way.
    index("sessions_campaign_started_idx").on(t.campaignId, t.startedAt, t.id),
    // One recording per server. Any number of earlier ones may still be closing.
    uniqueIndex("sessions_recording_guild_unique")
      .on(t.guildId)
      .where(sql`${t.guildId} is not null and ${t.status} = 'recording'`),
    check("sessions_status_check", oneOf(t.status, SESSION_STATUSES)),
    check("sessions_source_check", oneOf(t.source, SESSION_SOURCES)),
    check("sessions_billing_basis_check", oneOf(t.billingBasis, BILLING_BASES)),
  ],
);

// One row per voice that speaker detection found in a room recording. label
// is the userId its clips carry ("speaker:3") until the speakers are
// confirmed; then each label maps to a member, a named guest, or nobody.
// turns is the speaker's [start, end] seconds into the recording, merged for
// the timeline; samples are segment ids whose audio is kept in the artifact
// bucket for playback.
export const sessionSpeakers = pgTable(
  "session_speakers",
  {
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id, { onDelete: "cascade" })
      .notNull(),
    label: varchar("label", { length: 20 }).notNull(),
    position: integer("position").notNull(),
    talkSeconds: real("talk_seconds").notNull(),
    turns: jsonb("turns").$type<[number, number][]>().notNull(),
    samples: jsonb("samples").$type<string[]>().notNull(),
    embedding: real("embedding").array(),
    userId: varchar("user_id", { length: 20 }).references(() => users.id),
    guestName: text("guest_name"),
    ignored: boolean("ignored").notNull().default(false),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.label] }),
    index("session_speakers_user_idx").on(t.userId),
    check(
      "session_speakers_assignment_check",
      sql`(${t.userId} is not null)::int + (${t.guestName} is not null)::int + ${t.ignored}::int <= 1`,
    ),
  ],
);

// What a naming of a room recording stands for (speaker-naming.ts): every
// voice as [label, user id, guest name, left out]. Kept whenever names are
// saved, so a recap's naming still says which voices it was written without.
export const sessionNamings = pgTable(
  "session_namings",
  {
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id, { onDelete: "cascade" })
      .notNull(),
    naming: text("naming").notNull(),
    names: jsonb("names").$type<[string, string | null, string | null, boolean][]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.naming] })],
);

export const processingRuns = pgTable(
  "processing_runs",
  {
    id: uuid("id").primaryKey(),
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id, { onDelete: "cascade" })
      .notNull(),
    kind: varchar("kind", { length: 20 }).$type<ProcessingRunKind>().notNull(),
    status: varchar("status", { length: 20 }).$type<ProcessingRunStatus>().notNull(),
    // Only inference regeneration consumes an artifact created by another run.
    // A run's own outputs are resolved through sessionArtifacts.generatedByRunId.
    sourceTranscriptArtifactId: uuid("source_transcript_artifact_id"),
    recap: text("recap"),
    recapSections: jsonb("recap_sections").$type<SessionRecap>(),
    title: text("title"),
    notificationChannelId: varchar("notification_channel_id", { length: 20 }),
    // The public "recording" notice /start posted in that channel, updated
    // when the recording stops.
    recordingNoticeMessageId: varchar("recording_notice_message_id", { length: 20 }),
    notificationStatus: varchar("notification_status", { length: 20 }).$type<NotificationStatus>(),
    // For a recording: when a message in that channel first said that some of
    // its audio isn't saved yet (noteUnsavedAudioTold).
    unsavedAudioToldAt: timestamp("unsaved_audio_told_at"),
    error: text("error"),
    // Set while the run is paused until an admin fixes the AI settings or
    // storage is back (see HOLD_REASONS); `error` then holds the details.
    waitingFor: varchar("waiting_for", { length: 40 }).$type<HoldReason>(),
    // When the hold began, whatever its reasons since: the worker's upper
    // bound on a hold (heldTooLong) counts from it.
    waitingSince: timestamp("waiting_since"),
    // When the current reason began, for the admin failures page's "waiting
    // since". Null for holds from before it was kept.
    waitingReasonSince: timestamp("waiting_reason_since"),
    // Set while the run's AI work waits for the DM's billing (billing-waits.ts).
    // Unlike waiting_for no job wakes it and it never gives up: the run is
    // parked here until releaseBillingWaits queues its work again.
    billingWaitingSince: timestamp("billing_waiting_since"),
    // For a room recording, which names its transcript and its recap have
    // (speaker-naming.ts). Another naming of the session sends the run back to
    // put its transcript together again (useNewNames), and until it has
    // written the recap again, that still has the earlier names. Null until
    // it has them.
    transcriptNaming: text("transcript_naming"),
    // The same for its session ledger. Null for runs from before it was kept.
    ledgerNaming: text("ledger_naming"),
    recapNaming: text("recap_naming"),
    // No longer read or written: the namings above replaced it. Kept so that
    // processes from before them keep working while a deploy replaces them.
    speakersConfirmedAt: timestamp("speakers_confirmed_at", { withTimezone: true }),
    // The answer a model gave this run's current step when storing what came of
    // it failed, so the next try doesn't ask, and pay, again (kept-answers.ts).
    keptAnswer: jsonb("kept_answer").$type<KeptAnswer>(),
    // The status a failed run was in when it failed: the step that failed.
    // Null for runs that have not failed and for failures from before it was kept.
    failedStep: varchar("failed_step", { length: 20 }).$type<ProcessingRunStatus>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
  },
  (t) => [
    index("processing_runs_status_idx").on(t.status),
    index("processing_runs_session_idx").on(t.sessionId),
    // Held runs, for the failures page and its badge (aiBusyHoldingSql).
    index("processing_runs_waiting_for_idx")
      .on(t.waitingFor)
      .where(sql`${t.waitingFor} is not null`),
    index("processing_runs_billing_waiting_idx")
      .on(t.billingWaitingSince)
      .where(sql`${t.billingWaitingSince} is not null`),
    check("processing_runs_kind_check", oneOf(t.kind, PROCESSING_RUN_KINDS)),
    check("processing_runs_status_check", oneOf(t.status, PROCESSING_RUN_STATUSES)),
    check("processing_runs_waiting_for_check", oneOf(t.waitingFor, HOLD_REASONS)),
    check(
      "processing_runs_notification_status_check",
      oneOf(t.notificationStatus, NOTIFICATION_STATUSES),
    ),
    check(
      "processing_runs_source_transcript_kind_check",
      sql`${t.sourceTranscriptArtifactId} is null or ${t.kind} = 'inference'`,
    ),
  ],
);

// A campaign's AI work apart from its runs that waits for the DM's billing:
// its world chain, its recap links or its recap backfill. Their jobs end when
// they find billing inactive, and this row is what queues them again
// (releaseBillingWaits). session_id is the session the work stopped at.
export const campaignBillingWaits = pgTable(
  "campaign_billing_waits",
  {
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id, { onDelete: "cascade" })
      .notNull(),
    work: varchar("work", { length: 20 }).$type<CampaignBillingWork>().notNull(),
    // Null once that session is deleted: the work is then simply queued again.
    sessionId: varchar("session_id", { length: 30 }).references(() => sessions.id, {
      onDelete: "set null",
    }),
    since: timestamp("since").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.campaignId, t.work] }),
    index("campaign_billing_waits_session_idx").on(t.sessionId),
    check("campaign_billing_waits_work_check", oneOf(t.work, CAMPAIGN_BILLING_WORK)),
  ],
);

// A campaign's recap links or recap backfill whose job gave up after its
// attempts, for the admin failures page (stopped-work.ts). The row goes when
// an admin starts the work again, or a job of it gets somewhere.
export const stoppedCampaignWork = pgTable(
  "stopped_campaign_work",
  {
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id, { onDelete: "cascade" })
      .notNull(),
    work: varchar("work", { length: 20 }).$type<StoppableCampaignWork>().notNull(),
    error: text("error").notNull(),
    stoppedAt: timestamp("stopped_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.campaignId, t.work] }),
    check("stopped_campaign_work_work_check", oneOf(t.work, STOPPABLE_CAMPAIGN_WORK)),
  ],
);

// The ids of deleted sessions, written by deleteSession. The bot may still hold
// clips of one on its disk. It deletes them only for an id listed here: a
// session merely missing could mean the wrong or a new database.
export const deletedSessions = pgTable("deleted_sessions", {
  id: varchar("id", { length: 30 }).primaryKey(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }).defaultNow().notNull(),
});

// Stored objects whose rows are gone: a deleted session's audio, transcripts
// and ledgers, and the avatars of world pages it created. Written in the same
// transaction that deletes the rows, so a crash before the objects are removed
// leaves them listed here; the web app removes them right away and the worker
// sweeps whatever is left. bucket is null for the audio bucket. An object
// storage refused waits longer each time (attempts, next_try_at, in UTC), so
// it never holds up newer ones.
export const orphanedObjects = pgTable(
  "orphaned_objects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: varchar("kind", { length: 20 }).$type<"audio" | "artifact">().notNull(),
    bucket: text("bucket"),
    objectKey: text("object_key").notNull(),
    attempts: integer("attempts").default(0).notNull(),
    nextTryAt: timestamp("next_try_at")
      .default(sql`(now() at time zone 'UTC')`)
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("orphaned_objects_next_try_idx").on(t.nextTryAt)],
);

// The object body lives in private S3-compatible storage. Rows retain immutable
// provenance and integrity metadata; isCurrent identifies the version published
// for a session.
export const sessionArtifacts = pgTable(
  "session_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id, { onDelete: "cascade" })
      .notNull(),
    generatedByRunId: uuid("generated_by_run_id").references(() => processingRuns.id, {
      onDelete: "set null",
    }),
    kind: varchar("kind", { length: 30 }).$type<SessionArtifactKind>().notNull(),
    bucket: text("bucket").notNull(),
    objectKey: text("object_key").notNull(),
    contentType: varchar("content_type", { length: 100 }).notNull(),
    formatVersion: integer("format_version").default(1).notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    isCurrent: boolean("is_current").default(false).notNull(),
    // Of a transcript, the clips the session had whose words are not in it, also
    // of voices left out in Who's who. What becomes of them later changes nothing
    // here (publishedGapSql). Null for one from before this was kept, until the
    // worker has read its file (noteTranscriptGaps).
    gapSegmentIds: text("gap_segment_ids").array(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("session_artifacts_run_kind_unique").on(t.generatedByRunId, t.kind),
    uniqueIndex("session_artifacts_current_kind_unique")
      .on(t.sessionId, t.kind)
      .where(sql`${t.isCurrent} = true`),
    index("session_artifacts_session_idx").on(t.sessionId),
    check("session_artifacts_kind_check", oneOf(t.kind, SESSION_ARTIFACT_KINDS)),
  ],
);

// Audio metadata is the durable manifest for a session. Every registered clip
// has a stable key in private S3-compatible object storage.
export const sessionSegments = pgTable(
  "session_segments",
  {
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id, { onDelete: "cascade" })
      .notNull(),
    segmentId: varchar("segment_id", { length: 100 }).notNull(),
    audioObjectKey: text("audio_object_key").notNull(),
    recordedAt: text("recorded_at").notNull(),
    // When the clip's audio closed (ISO). Null for clips recorded before it
    // was kept and for clips recovered after a crash.
    endedAt: text("ended_at"),
    userId: varchar("user_id", { length: 20 }).notNull(),
    username: text("username"),
    audioStatus: varchar("audio_status", { length: 20 }).$type<AudioStatus>().notNull(),
    transcriptionRunId: uuid("transcription_run_id").references(() => processingRuns.id, {
      onDelete: "set null",
    }),
    transcriptionStatus: varchar("transcription_status", {
      length: 20,
    }).$type<TranscriptionStatus>(),
    transcriptionJobId: uuid("transcription_job_id"),
    transcript: jsonb("transcript").$type<TranscriptSegment>(),
    transcribedAt: timestamp("transcribed_at"),
    error: text("error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.sessionId, t.segmentId] }),
    index("session_segments_run_status_idx").on(t.transcriptionRunId, t.transcriptionStatus),
    index("session_segments_live_transcript_idx").on(t.sessionId, t.transcribedAt),
    index("session_segments_session_audio_idx").on(t.sessionId, t.audioStatus),
    // Clips that left a gap (audio never saved, or Whisper gave up), for the
    // failures page's "partial" problems and its badge. Gaps are rare, so
    // this stays small where a scan of every clip would not.
    index("session_segments_gaps_idx")
      .on(t.sessionId)
      .where(sql`${t.audioStatus} = 'failed' or ${t.transcriptionStatus} = 'failed'`),
    // Clips that came in after the transcript was made (hasPublishedGapSql).
    index("session_segments_created_idx").on(t.sessionId, t.createdAt),
    check("session_segments_audio_status_check", oneOf(t.audioStatus, AUDIO_STATUSES)),
    check(
      "session_segments_transcription_status_check",
      oneOf(t.transcriptionStatus, TRANSCRIPTION_STATUSES),
    ),
  ],
);

// One wiki page in a campaign's world. Its content lives in revisions; the row
// holds what does not change from session to session.
export const worldPages = pgTable(
  "world_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    slug: varchar("slug", { length: 100 }).notNull(),
    kind: varchar("kind", { length: 20 }).$type<WorldPageKind>().notNull(),
    // The player whose character this page describes.
    memberUserId: varchar("member_user_id", { length: 20 }).references(() => users.id),
    avatarId: uuid("avatar_id"),
    createdInSessionId: varchar("created_in_session_id", { length: 30 })
      .references(() => sessions.id)
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("world_pages_campaign_slug_unique").on(t.campaignId, t.slug),
    check("world_pages_kind_check", oneOf(t.kind, WORLD_PAGE_KINDS)),
  ],
);

// Immutable page content written by one session's world update. The page as of
// session N is its newest revision from a session that started at or before N.
export const worldPageRevisions = pgTable(
  "world_page_revisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pageId: uuid("page_id")
      .references(() => worldPages.id)
      .notNull(),
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id)
      .notNull(),
    content: jsonb("content").$type<WorldPageContent>().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("world_page_revisions_page_session_unique").on(t.pageId, t.sessionId),
    index("world_page_revisions_session_idx").on(t.sessionId),
  ],
);

// Every uploaded avatar is kept; world_pages.avatar_id names the one shown.
export const worldPageAvatars = pgTable(
  "world_page_avatars",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pageId: uuid("page_id")
      .references(() => worldPages.id)
      .notNull(),
    bucket: text("bucket").notNull(),
    objectKey: text("object_key").notNull(),
    contentType: varchar("content_type", { length: 100 }).notNull(),
    byteSize: bigint("byte_size", { mode: "number" }).notNull(),
    sha256: varchar("sha256", { length: 64 }).notNull(),
    uploadedByUserId: varchar("uploaded_by_user_id", { length: 20 }).references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("world_page_avatars_page_idx").on(t.pageId)],
);

// The slug of a page merged into another, so links and bookmarks to it lead
// to the page that kept its facts.
export const worldPageRedirects = pgTable(
  "world_page_redirects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    slug: varchar("slug", { length: 100 }).notNull(),
    pageId: uuid("page_id")
      .references(() => worldPages.id)
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("world_page_redirects_campaign_slug_unique").on(t.campaignId, t.slug),
    index("world_page_redirects_page_idx").on(t.pageId),
  ],
);

// A recap epic moment featuring a page, copied so the page keeps it even if
// the session's recap is regenerated later.
export const worldPageMoments = pgTable(
  "world_page_moments",
  {
    pageId: uuid("page_id")
      .references(() => worldPages.id)
      .notNull(),
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id)
      .notNull(),
    position: integer("position").notNull(),
    moment: jsonb("moment").$type<WorldMoment>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.pageId, t.sessionId, t.position] }),
    index("world_page_moments_session_idx").on(t.sessionId),
  ],
);

// The world update of one session. Sessions update the world oldest first, so
// a row exists for every finished session up to the newest one processed.
export const worldUpdates = pgTable(
  "world_updates",
  {
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id)
      .primaryKey(),
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    status: varchar("status", { length: 20 }).$type<WorldUpdateStatus>().notNull(),
    attempts: integer("attempts").default(0).notNull(),
    report: jsonb("report").$type<WorldUpdateReport>(),
    // What the update changed on each page, kept so the session page never
    // compares whole revisions. Null for updates recorded before it was kept.
    changes: jsonb("changes").$type<StoredWorldPageChange[]>(),
    // The pages the update rewrote, as they stood before it (kind, player,
    // last change), so deleting the session can put them back. Pages it
    // created are not listed. Null for updates recorded before it was kept.
    pagesBefore: jsonb("pages_before").$type<WorldPageBefore[]>(),
    error: text("error"),
    // Set while a pending update is paused until an admin picks a model.
    waitingFor: varchar("waiting_for", { length: 40 }).$type<HoldReason>(),
    // When the hold began, whatever its reasons since: the worker's upper
    // bound on a hold (heldTooLong) counts from it.
    waitingSince: timestamp("waiting_since"),
    // When the current reason began, for the admin failures page's "waiting
    // since". Null for holds from before it was kept.
    waitingReasonSince: timestamp("waiting_reason_since"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("world_updates_campaign_idx").on(t.campaignId),
    // Pending world updates, for listStuckWorldUpdates and the badge.
    index("world_updates_pending_idx")
      .on(t.campaignId)
      .where(sql`${t.status} = 'pending'`),
    // Held world updates, likewise.
    index("world_updates_waiting_for_idx")
      .on(t.waitingFor)
      .where(sql`${t.waitingFor} is not null`),
    check("world_updates_status_check", oneOf(t.status, WORLD_UPDATE_STATUSES)),
    check("world_updates_waiting_for_check", oneOf(t.waitingFor, HOLD_REASONS)),
  ],
);

// Whether a session's recap has been linked to the world, and from which
// version of the recap. A recap regenerated since no longer matches recap_hash,
// so its links stop showing until it is linked again.
export const worldRecapLinkRuns = pgTable(
  "world_recap_link_runs",
  {
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id)
      .primaryKey(),
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    // md5 of sessions.recap_sections as Postgres prints it.
    recapHash: varchar("recap_hash", { length: 32 }).notNull(),
    status: varchar("status", { length: 20 }).$type<RecapLinkStatus>().notNull(),
    error: text("error"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    index("world_recap_link_runs_campaign_idx").on(t.campaignId),
    check("world_recap_link_runs_status_check", oneOf(t.status, RECAP_LINK_STATUSES)),
  ],
);

// One phrase of a session's recap that means a page, as the linking model read
// it. `sentence` is the recap sentence holding it, for the page's "Mentioned
// in" list, or null when the phrase is not about this session.
export const worldRecapLinks = pgTable(
  "world_recap_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id)
      .notNull(),
    // Removed with the page: a rebuilt world has new pages to link instead.
    pageId: uuid("page_id")
      .references(() => worldPages.id, { onDelete: "cascade" })
      .notNull(),
    field: varchar("field", { length: 40 }).notNull(),
    phrase: text("phrase").notNull(),
    occurrence: integer("occurrence").notNull(),
    // Reading order within the recap.
    position: integer("position").notNull(),
    sentence: jsonb("sentence").$type<MentionSentence>(),
  },
  (t) => [
    index("world_recap_links_session_idx").on(t.sessionId),
    index("world_recap_links_page_idx").on(t.pageId),
  ],
);

// A change to the world that someone asked Libby for and applied by hand.
// `snapshot` holds every row the edit touched as it was before, so the edit can
// be undone while nothing newer has touched the world.
export const worldEdits = pgTable(
  "world_edits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    userId: varchar("user_id", { length: 20 })
      .references(() => users.id)
      .notNull(),
    summary: text("summary").notNull(),
    changes: jsonb("changes").$type<WorldEditChange[]>().notNull(),
    snapshot: jsonb("snapshot").$type<WorldEditSnapshot>().notNull(),
    // What the edit did to each page it touched, for those pages' history.
    // Null for edits applied before history recorded them.
    pages: jsonb("pages").$type<WorldEditPageRecord[]>(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    undoneAt: timestamp("undone_at"),
    undoneByUserId: varchar("undone_by_user_id", { length: 20 }).references(() => users.id),
  },
  (t) => [index("world_edits_campaign_idx").on(t.campaignId, t.createdAt)],
);

// A change set Libby proposed in Ask Libby, held here so applying it can only
// ever write what the server itself proposed: the browser sends back the id,
// never the edit. Only the person it was proposed to can apply it, once.
export const worldEditProposals = pgTable("world_edit_proposals", {
  id: uuid("id").primaryKey().defaultRandom(),
  campaignId: uuid("campaign_id")
    .references(() => campaigns.id)
    .notNull(),
  userId: varchar("user_id", { length: 20 })
    .references(() => users.id)
    .notNull(),
  edit: jsonb("edit").$type<WorldEdit>().notNull(),
  // Stamped and compared by the database's clock (see applyWorldEditProposal).
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  appliedEditId: uuid("applied_edit_id").references(() => worldEdits.id, {
    onDelete: "set null",
  }),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
});

// The Discord messages that are Libby's Ask Libby answers. A Discord reply
// to one of these is a follow-up question; a reply to any other message of
// hers (reminders, session links, /start and /stop announcements, her
// refusal and error notes) is not. Kept for ASK_ANSWER_RETENTION_DAYS and
// pruned whenever new answers are recorded.
export const discordAskAnswers = pgTable(
  "discord_ask_answers",
  {
    messageId: varchar("message_id", { length: 20 }).primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index("discord_ask_answers_created_idx").on(t.createdAt)],
);

// Each person's Ask Libby conversation in a campaign, so it is still there
// after a reload or on another device. `messages` holds the AI SDK's UI
// messages as the web pane shows them, capped by capAskLibbyConversation.
// Only its owner ever reads it.
// Removing them from the campaign deletes it (removeCampaignMember), and
// deleting the campaign or the person deletes it with them.
export const askLibbyConversations = pgTable(
  "ask_libby_conversations",
  {
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id, { onDelete: "cascade" })
      .notNull(),
    userId: varchar("user_id", { length: 20 })
      .references(() => users.id, { onDelete: "cascade" })
      .notNull(),
    // Starting a new conversation gives it a new id and empties `messages`,
    // so a late save for the old one can be told apart and refused.
    conversationId: uuid("conversation_id").notNull(),
    messages: jsonb("messages").$type<AskLibbyMessage[]>().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.userId] })],
);

// Short notes from applied edits that every later recap and world update reads,
// so the same mistake is not made again, even when the world is rebuilt.
export const worldCorrections = pgTable(
  "world_corrections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id")
      .references(() => campaigns.id)
      .notNull(),
    editId: uuid("edit_id").references(() => worldEdits.id, { onDelete: "set null" }),
    note: text("note").notNull(),
    createdByUserId: varchar("created_by_user_id", { length: 20 }).references(() => users.id),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    retiredAt: timestamp("retired_at"),
  },
  (t) => [
    index("world_corrections_campaign_idx").on(t.campaignId),
    // A page's history asks whether each edit left a note.
    index("world_corrections_edit_idx").on(t.editId),
  ],
);

// Where Libby sends AI requests. The API key is encrypted with SECRETS_KEY
// (see secrets.ts); apiKeyHint keeps its last characters for the admin page.
// discoveredModels is the provider's last model list; enabledModels are the
// ones admins can pick, which may include IDs typed by hand.
export const aiProviders = pgTable(
  "ai_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: varchar("name", { length: 100 }).notNull(),
    kind: varchar("kind", { length: 20 }).$type<AiProviderKind>().notNull(),
    baseUrl: text("base_url"),
    apiKeyCiphertext: text("api_key_ciphertext"),
    apiKeyHint: varchar("api_key_hint", { length: 8 }),
    discoveredModels: jsonb("discovered_models").$type<string[]>().notNull().default([]),
    enabledModels: jsonb("enabled_models").$type<string[]>().notNull().default([]),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    checkError: text("check_error"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex("ai_providers_name_idx").on(t.name),
    check("ai_providers_kind_check", oneOf(t.kind, AI_PROVIDER_KINDS)),
  ],
);

// A provider Libby cannot reach for one job: connections refused, DNS
// failing, or a gateway answering 502/503/504. Work of that job is held (waiting_for is
// an unreachable reason) instead of spending retries. One worker at a time
// claims a probe of the provider (next_probe_at, backing off to every ten
// minutes). When a probe gets an answer, answered_at lets held work try its
// own requests; the first that gets an answer deletes the row, and one that
// finds the provider still down clears answered_at again. base_url is the
// address that failed, so a provider whose address an admin changes is tried
// again at once.
export const aiOutages = pgTable(
  "ai_outages",
  {
    providerId: uuid("provider_id")
      .references(() => aiProviders.id, { onDelete: "cascade" })
      .notNull(),
    // The job whose requests failed. Transcription, recaps and diarization ask different
    // endpoints of a provider, so one can be down while another answers.
    job: varchar("job", { length: 20 }).$type<AiHeldJob>().notNull(),
    baseUrl: text("base_url").notNull(),
    error: text("error").notNull(),
    startedAt: timestamp("started_at").notNull(),
    probes: integer("probes").default(0).notNull(),
    nextProbeAt: timestamp("next_probe_at").notNull(),
    probeStartedAt: timestamp("probe_started_at"),
    answeredAt: timestamp("answered_at"),
  },
  (t) => [
    primaryKey({ columns: [t.providerId, t.job] }),
    check("ai_outages_job_check", oneOf(t.job, AI_HELD_JOBS)),
  ],
);

// A bucket of the object storage the worker can't read from, or write to. Work
// that needs it is held (waiting_for is storage_unreachable) instead of
// spending retries. The first failure inserts the row; every worker tries the
// storage again every few seconds (checked_at, when one last found it away)
// until it answers one of them (ended_at). A row that nobody has checked for a
// while is from a worker that died, and says nothing. While a worker still
// can't reach the storage, those that can say so (answered_at, answered_by),
// and that worker leaves the work to them (storage-outages.ts).
export const storageOutages = pgTable(
  "storage_outages",
  {
    bucket: text("bucket").notNull(),
    operation: varchar("operation", { length: 5 }).$type<StorageOperation>().notNull(),
    error: text("error").notNull(),
    startedAt: timestamp("started_at").notNull(),
    checkedAt: timestamp("checked_at").notNull(),
    endedAt: timestamp("ended_at"),
    answeredAt: timestamp("answered_at"),
    answeredBy: varchar("answered_by", { length: 36 }),
  },
  (t) => [
    primaryKey({ columns: [t.bucket, t.operation] }),
    check("storage_outages_operation_check", oneOf(t.operation, STORAGE_OPERATIONS)),
  ],
);

// Trouble that only the bot can see, for the failures page (recorder-problems.ts).
export const recorderProblems = pgTable(
  "recorder_problems",
  {
    kind: varchar("kind", { length: 20 }).$type<RecorderProblemKind>().primaryKey(),
    state: varchar("state", { length: 10 }).$type<RecorderProblemState>().notNull(),
    since: timestamp("since", { withTimezone: true }).notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check("recorder_problems_kind_check", oneOf(t.kind, RECORDER_PROBLEM_KINDS)),
    check("recorder_problems_state_check", oneOf(t.state, RECORDER_PROBLEM_STATES)),
  ],
);

// What each service was started with, where they must agree (audio-limit.ts).
// Null: no limit, or a value Libby can't read.
export const serviceSettings = pgTable(
  "service_settings",
  {
    service: varchar("service", { length: 20 }).$type<LibbyService>().primaryKey(),
    audioKeepDays: integer("audio_keep_days"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
  },
  (t) => [check("service_settings_service_check", oneOf(t.service, LIBBY_SERVICES))],
);

// A provider that answered 429 Too Many Requests to one job's requests, such
// as a local server at its concurrency limit. One 429 is only a strike (strikes, last_rejected_at);
// a second in a row, or one with Retry-After, makes the provider busy
// (held_since): work that needs it is held (waiting_for is a busy reason)
// until busy_until; then one request is let through, and the next may go at
// release_at if it has not been answered, with held jobs woken in turn up to
// queued_until. Any other answer to a request sent since the provider became
// busy deletes the row. The worker's busy.ts owns these rules; every change
// goes through updateAiBusy, one at a time.
export const aiBusyProviders = pgTable(
  "ai_busy_providers",
  {
    providerId: uuid("provider_id")
      .references(() => aiProviders.id, { onDelete: "cascade" })
      .notNull(),
    // The job whose requests got 429s: a server may limit transcription and
    // chat completions separately.
    job: varchar("job", { length: 20 }).$type<AiHeldJob>().notNull(),
    baseUrl: text("base_url").notNull(),
    error: text("error").notNull(),
    strikes: integer("strikes").notNull(),
    // How many times the hold was set or extended after it had run out, for
    // the backoff.
    holds: integer("holds").default(0).notNull(),
    lastRejectedAt: timestamp("last_rejected_at").notNull(),
    heldSince: timestamp("held_since"),
    busyUntil: timestamp("busy_until"),
    releaseAt: timestamp("release_at"),
    queuedUntil: timestamp("queued_until"),
  },
  (t) => [
    primaryKey({ columns: [t.providerId, t.job] }),
    check("ai_busy_providers_job_check", oneOf(t.job, AI_HELD_JOBS)),
  ],
);

// The model each job uses. campaignId null is the default for every campaign;
// a campaign row overrides that one job for that campaign.
export const aiModelAssignments = pgTable(
  "ai_model_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    campaignId: uuid("campaign_id").references(() => campaigns.id, { onDelete: "cascade" }),
    job: varchar("job", { length: 20 }).$type<AiJob>().notNull(),
    providerId: uuid("provider_id")
      .references(() => aiProviders.id)
      .notNull(),
    model: varchar("model", { length: 200 }).notNull(),
    reasoningEffort: varchar("reasoning_effort", { length: 10 }).$type<AiReasoningEffort>(),
    updatedByUserId: varchar("updated_by_user_id", { length: 20 }).references(() => users.id),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    unique("ai_model_assignments_scope_job_key").on(t.campaignId, t.job).nullsNotDistinct(),
    index("ai_model_assignments_provider_idx").on(t.providerId),
    check("ai_model_assignments_job_check", oneOf(t.job, AI_JOBS)),
    check(
      "ai_model_assignments_effort_check",
      sql`${t.reasoningEffort} is null or ${oneOf(t.reasoningEffort, AI_REASONING_EFFORTS)}`,
    ),
  ],
);

// A failed world update an admin has marked handled on the failures page.
// failed_at is the world update's updated_at when it was marked, so it is
// handled only while that same failure stands: a retry that fails again
// changes updated_at and opens it again.
export const handledWorldUpdates = pgTable("handled_world_updates", {
  sessionId: varchar("session_id", { length: 30 })
    .references(() => worldUpdates.sessionId, { onDelete: "cascade" })
    .primaryKey(),
  failedAt: timestamp("failed_at").notNull(),
  handledByUserId: varchar("handled_by_user_id", { length: 20 }).references(() => users.id, {
    onDelete: "set null",
  }),
  handledAt: timestamp("handled_at").defaultNow().notNull(),
});

// A campaign's world chain stopped at a session from before ledgers
// (listStuckWorldUpdates' "needs-recap") that a site admin marked handled,
// so dormant old campaigns can come off the badge without rewriting their
// recaps. One row per campaign, naming the session the chain stood at: once
// the chain stops at another session, the entry is open again.
export const handledWorldHeads = pgTable("handled_world_heads", {
  campaignId: uuid("campaign_id")
    .references(() => campaigns.id, { onDelete: "cascade" })
    .primaryKey(),
  sessionId: varchar("session_id", { length: 30 })
    .references(() => sessions.id, { onDelete: "cascade" })
    .notNull(),
  handledByUserId: varchar("handled_by_user_id", { length: 20 }).references(() => users.id, {
    onDelete: "set null",
  }),
  handledAt: timestamp("handled_at").defaultNow().notNull(),
});

// How many clips of a session the Discord bot couldn't use and keeps on its own
// disk (saveUnusedClips). A session that never had any has no row. Shown on the
// failures page until the bot finds none, or an admin marks it handled; a clip
// the bot hadn't seen opens it again.
export const unusedClips = pgTable(
  "unused_clips",
  {
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id, { onDelete: "cascade" })
      .primaryKey(),
    clips: integer("clips").notNull(),
    // Every one ever found, by segment id (its file's name): what the session
    // lacks, also once an admin deleted the files. One that comes back isn't new.
    segmentIds: text("segment_ids").array().notNull(),
    // When the bot last found a new one.
    foundAt: timestamp("found_at", { withTimezone: true }).defaultNow().notNull(),
    handledAt: timestamp("handled_at", { withTimezone: true }),
    handledByUserId: varchar("handled_by_user_id", { length: 20 }).references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    check("unused_clips_clips_check", sql`${t.clips} >= 0 and cardinality(${t.segmentIds}) > 0`),
  ],
);

// A clip of somebody who wasn't part of the session that the Discord bot can't
// delete from its own disk (undeleted-clips.ts). The row goes once the file is gone.
export const undeletedClips = pgTable(
  "undeleted_clips",
  {
    sessionId: varchar("session_id", { length: 30 })
      .references(() => sessions.id, { onDelete: "cascade" })
      .notNull(),
    // What its files' names start with.
    segmentId: text("segment_id").notNull(),
    // When the disk was first found to refuse it.
    since: timestamp("since", { withTimezone: true }).defaultNow().notNull(),
    handledAt: timestamp("handled_at", { withTimezone: true }),
    handledByUserId: varchar("handled_by_user_id", { length: 20 }).references(() => users.id, {
      onDelete: "set null",
    }),
  },
  (t) => [primaryKey({ columns: [t.sessionId, t.segmentId] })],
);

// A session problem on the admin failures page that a site admin marked
// handled. A problem is one run's failure, gaps or stall, so a later run that
// fails again shows up as new.
export const handledSessionProblems = pgTable(
  "handled_session_problems",
  {
    runId: uuid("run_id")
      .references(() => processingRuns.id, { onDelete: "cascade" })
      .notNull(),
    kind: varchar("kind", { length: 20 }).$type<SessionProblemKind>().notNull(),
    handledByUserId: varchar("handled_by_user_id", { length: 20 }).references(() => users.id, {
      onDelete: "set null",
    }),
    handledAt: timestamp("handled_at").defaultNow().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.kind] }),
    check("handled_session_problems_kind_check", oneOf(t.kind, SESSION_PROBLEM_KINDS)),
  ],
);
