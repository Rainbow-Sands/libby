import { and, desc, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { withoutParams } from "./stored-error.ts";
import { audioKeptFromSql, sessionAudioKept, type AudioKept } from "./audio-limit.ts";
import { runBillingWaitSql, worldBillingWaitSql } from "./billing-wait-sql.ts";
import { db } from "./client.ts";
import { listAiSlowHolds } from "./ai-slow.ts";
import type { SessionArtifactKind, SessionArtifactRef } from "./artifacts.ts";
import {
  isAiBusyWait,
  isAiOutageWait,
  STORAGE_WAIT_REASON,
  type HoldReason,
  type CampaignMemberRole,
  type ProcessingRunKind,
  type ProcessingRunStatus,
  type RecordingControl,
  type SessionStatus,
  type SessionWaitReason,
} from "./domain.ts";
import {
  campaignReminders,
  campaigns,
  campaignMembers,
  processingRuns,
  sessionArtifacts,
  sessions,
  users,
  worldUpdates,
} from "./schema.ts";
import type { SessionRecap } from "./session-notes.ts";
import {
  everyoneLeftOutSql,
  nothingToRecapSql,
  transcriptHasLinesSql,
} from "./silent-transcript.ts";
import {
  ledgerLeftOutSql,
  notesHoldLeftOutSql,
  recapLeftOutSql,
  recapNamesBehindSql,
  recapRenamedSql,
  worldLeftOutSql,
} from "./speaker-naming.ts";
import { heldForOutageSql } from "./storage-outages.ts";
import { recordingDoubtSql, stallSql, withStalls, type RecordingDoubt } from "./stuck-run-check.ts";
import { laterSessionApplied } from "./world-chain-sql.ts";
import { withWorldStalls, worldStallColumns } from "./world-stall-check.ts";
import type { TableMember } from "./transcript.ts";

// dm is the username of its DM, to tell campaigns of the same name apart.
export async function getCampaignsForGuild(guildId: string) {
  return db
    .select({
      id: campaigns.id,
      name: campaigns.name,
      createdAt: campaigns.createdAt,
      dm: sql<string | null>`(
        select ${users.username} from ${campaignMembers}
        join ${users} on ${users.id} = ${campaignMembers.userId}
        where ${campaignMembers.campaignId} = ${sql.raw('"campaigns"."id"')}
          and ${campaignMembers.role} = 'dm'
        limit 1
      )`,
    })
    .from(campaigns)
    .where(eq(campaigns.guildId, guildId))
    .orderBy(campaigns.name);
}

export interface GuildChatCampaign {
  id: string;
  name: string;
  // The channel /reminder posts in, if one is set.
  reminderChannelId: string | null;
  // Whether the asker may see the campaign: a member, or an admin.
  canAccess: boolean;
}

// The campaigns linked to a guild with what the bot needs to pick the one a
// question is about and to check the asker may see it, in one query.
export async function getGuildChatCampaigns(
  guildId: string,
  userId: string,
): Promise<GuildChatCampaign[]> {
  return db
    .select({
      id: campaigns.id,
      name: campaigns.name,
      reminderChannelId: campaignReminders.channelId,
      canAccess: sql<boolean>`(
        exists (
          select 1 from ${users} where ${users.id} = ${userId} and ${users.isAdmin} = true
        ) or exists (
          select 1 from ${campaignMembers}
          where ${campaignMembers.campaignId} = ${campaigns.id}
            and ${campaignMembers.userId} = ${userId}
        )
      )`,
    })
    .from(campaigns)
    .leftJoin(campaignReminders, eq(campaignReminders.campaignId, campaigns.id))
    .where(eq(campaigns.guildId, guildId))
    .orderBy(campaigns.name);
}

export async function listCampaigns() {
  return db
    .select({ id: campaigns.id, name: campaigns.name })
    .from(campaigns)
    .orderBy(campaigns.name);
}

export async function getCampaignsForUser(userId: string) {
  // Admins see every campaign; everyone else sees the ones they belong to.
  const admin = sql<boolean>`exists (
    select 1 from ${users} where ${users.id} = ${userId} and ${users.isAdmin} = true
  )`;
  return db
    .select({
      id: campaigns.id,
      name: campaigns.name,
      // The user's part in the campaign; null when they see it only as an admin.
      role: campaignMembers.role,
      isAdmin: admin,
      // False until the DM runs /link-campaign in a Discord server.
      linked: sql<boolean>`${campaigns.guildId} is not null`,
    })
    .from(campaigns)
    .leftJoin(
      campaignMembers,
      and(eq(campaignMembers.campaignId, campaigns.id), eq(campaignMembers.userId, userId)),
    )
    .where(or(admin, isNotNull(campaignMembers.userId)))
    .orderBy(campaigns.name);
}

export async function isAdmin(userId: string): Promise<boolean> {
  const [user] = await db
    .select({ isAdmin: users.isAdmin })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return user?.isAdmin ?? false;
}

export interface CampaignAccess {
  isAdmin: boolean;
  isMember: boolean;
  canAccess: boolean;
}

export async function getCampaignAccess(
  campaignId: string,
  userId: string,
): Promise<CampaignAccess> {
  const [access] = await db
    .select({
      isAdmin: sql<boolean>`exists (
        select 1 from ${users}
        where ${users.id} = ${userId} and ${users.isAdmin} = true
      )`,
      isMember: sql<boolean>`exists (
        select 1 from ${campaignMembers}
        where ${campaignMembers.campaignId} = ${campaignId}
          and ${campaignMembers.userId} = ${userId}
      )`,
    })
    .from(sql`(select 1) as access_source`);
  const admin = access?.isAdmin ?? false;
  const member = access?.isMember ?? false;
  return { isAdmin: admin, isMember: member, canAccess: admin || member };
}

// Everyone getCampaignAccess would answer isMember or isAdmin for, for a
// recording that must know them while the database is down.
export async function getCampaignRoleHolders(
  campaignId: string,
): Promise<{ memberIds: string[]; adminIds: string[] }> {
  const [members, admins] = await Promise.all([
    db
      .select({ id: campaignMembers.userId })
      .from(campaignMembers)
      .where(eq(campaignMembers.campaignId, campaignId)),
    db.select({ id: users.id }).from(users).where(eq(users.isAdmin, true)),
  ]);
  return { memberIds: members.map(({ id }) => id), adminIds: admins.map(({ id }) => id) };
}

// The user ids of a campaign's members in the order they joined, so someone
// new comes last. Ids settle ties, so the order is always the same.
export async function listCampaignRoster(campaignId: string): Promise<string[]> {
  const members = await db
    .select({ id: campaignMembers.userId })
    .from(campaignMembers)
    .where(eq(campaignMembers.campaignId, campaignId))
    .orderBy(campaignMembers.joinedAt, campaignMembers.userId);
  return members.map(({ id }) => id);
}

export interface CampaignMember {
  id: string;
  username: string;
  role: CampaignMemberRole;
  characterName: string | null;
}

export interface CampaignMeta {
  guildId: string | null;
  name: string;
  dmId: string | null;
  recordingControl: RecordingControl;
}

// Lightweight lookup for command authorization: which guild owns the campaign,
// what it is called, who is its DM and who may start and stop recording it.
// Returns null if the campaign does not exist.
export async function getCampaignMeta(campaignId: string): Promise<CampaignMeta | null> {
  const [[campaign], [dm]] = await Promise.all([
    db
      .select({
        guildId: campaigns.guildId,
        name: campaigns.name,
        recordingControl: campaigns.recordingControl,
      })
      .from(campaigns)
      .where(eq(campaigns.id, campaignId))
      .limit(1),
    db
      .select({ userId: campaignMembers.userId })
      .from(campaignMembers)
      .where(and(eq(campaignMembers.campaignId, campaignId), eq(campaignMembers.role, "dm")))
      .limit(1),
  ]);
  if (!campaign) return null;

  return { ...campaign, dmId: dm?.userId ?? null };
}

export interface CampaignCastMember {
  userId: string;
  username: string;
  characterName: string;
}

// The players of a campaign that have a character assigned, for building the
// transcript's cast legend. Keyed by userId so callers can align it with the
// speaker labels used in the transcript body.
export async function getCampaignCast(campaignId: string): Promise<CampaignCastMember[]> {
  const rows = await db
    .select({
      userId: users.id,
      username: users.username,
      characterName: campaignMembers.characterName,
    })
    .from(campaignMembers)
    .innerJoin(users, eq(campaignMembers.userId, users.id))
    .where(and(eq(campaignMembers.campaignId, campaignId), eq(campaignMembers.role, "player")))
    .orderBy(users.username);

  return rows.filter((r): r is CampaignCastMember => r.characterName !== null);
}

// Every member of a campaign, game master first, then anyone who has left but
// played a character in one of its recapped sessions, for the cast legend that
// tells the model who narrates, who plays whom and, by elimination, who is a
// guest. Removing a player deletes their membership, so a regenerated or
// backfilled session would otherwise call them a guest and drop their actions.
// Former players come from the recaps' table stats, which name the character
// each speaker played then; the newest session's name wins.
export async function getCampaignTable(campaignId: string): Promise<TableMember[]> {
  const [rows, former] = await Promise.all([
    db
      .select({
        userId: users.id,
        username: users.username,
        role: campaignMembers.role,
        characterName: campaignMembers.characterName,
      })
      .from(campaignMembers)
      .innerJoin(users, eq(campaignMembers.userId, users.id))
      .where(eq(campaignMembers.campaignId, campaignId))
      .orderBy(users.username),
    db.execute<{ userId: string; username: string; characterName: string }>(sql`
      select distinct on (speaker->>'userId')
        speaker->>'userId' as "userId",
        coalesce(${users.username}, speaker->>'name') as "username",
        speaker->>'characterName' as "characterName"
      from ${sessions}
      cross join lateral jsonb_array_elements(${sessions.recapSections}->'stats'->'speakers') as speaker
      left join ${users} on ${users.id} = speaker->>'userId'
      where ${sessions.campaignId} = ${campaignId}
        and jsonb_typeof(${sessions.recapSections}->'stats'->'speakers') = 'array'
        and coalesce(speaker->>'characterName', '') <> ''
        and not exists (
          select 1 from ${campaignMembers}
          where ${campaignMembers.campaignId} = ${campaignId}
            and ${campaignMembers.userId} = speaker->>'userId'
        )
      order by speaker->>'userId', ${sessions.startedAt} desc
    `),
  ]);

  const members: TableMember[] = rows.toSorted(
    (a, b) => Number(b.role === "dm") - Number(a.role === "dm"),
  );
  const formerPlayers: TableMember[] = [...former]
    .map((row) => ({
      userId: row.userId,
      username: row.username,
      role: "former" as const,
      characterName: row.characterName,
    }))
    .toSorted((a, b) => a.username.localeCompare(b.username));
  return [...members, ...formerPlayers];
}

export interface CampaignSessionSummary {
  id: string;
  title: string | null;
  status: SessionStatus;
  startedAt: Date;
  endedAt: Date | null;
  // Why Libby is holding the session, for the AI settings or an AI service
  // outage, read the same way as the session page's (sessionWaitingFor), and
  // null once the session has stalled.
  waitingFor: SessionWaitReason | null;
  // How long the audio Libby still needs is kept (sessionAudioKept).
  audioKept: AudioKept | null;
  // Libby stopped partway through it, by the failures page's rule for a stuck
  // run (withStalls). False again once the run moves.
  stalled: boolean;
  // Libby stopped partway through its world update, by the failures page's
  // rule for a stuck one (withWorldStalls), so waitingFor is null. False
  // again once the update moves or a world job is queued for it.
  worldStalled: boolean;
  // Why it may not be recording although its status says so (recordingDoubtSql).
  recordingDoubt: RecordingDoubt | null;
}

export interface CampaignDetail {
  id: string;
  name: string;
  description: string | null;
  // False until the DM runs /link-campaign in a Discord server.
  linked: boolean;
  members: CampaignMember[];
  sessions: CampaignSessionSummary[];
}

export async function getCampaignDetail(campaignId: string): Promise<CampaignDetail | null> {
  const [[campaign], members, sessionRows] = await Promise.all([
    db.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1),
    db
      .select({
        id: users.id,
        username: users.username,
        role: campaignMembers.role,
        characterName: campaignMembers.characterName,
      })
      .from(campaignMembers)
      .innerJoin(users, eq(campaignMembers.userId, users.id))
      .where(eq(campaignMembers.campaignId, campaignId))
      .orderBy(campaignMembers.joinedAt),
    db
      .select({
        id: sessions.id,
        title: sessions.title,
        status: sessions.status,
        startedAt: sessions.startedAt,
        endedAt: sessions.endedAt,
        waitingFor: sessionWaitingFor(),
        audioFrom: audioKeptFromSql(),
        ...stallColumns(),
        ...worldStallColumns(),
        recordingDoubt: recordingDoubtSql(),
      })
      .from(sessions)
      .where(eq(sessions.campaignId, campaignId))
      .orderBy(desc(sessions.startedAt))
      .then(withStalls)
      .then(withWorldStalls),
  ]);
  if (!campaign) return null;

  return {
    id: campaign.id,
    name: campaign.name,
    description: campaign.description,
    linked: campaign.guildId !== null,
    members,
    sessions: sessionRows.map(({ audioFrom, ...session }) => ({
      ...session,
      audioKept: sessionAudioKept(session.status, audioFrom),
    })),
  };
}

export interface SessionDetail {
  id: string;
  campaignId: string;
  title: string | null;
  status: SessionStatus;
  startedAt: Date;
  endedAt: Date | null;
  transcriptArtifact: SessionArtifactRef | null;
  detailedRecordArtifact: SessionArtifactRef | null;
  ledgerArtifact: SessionArtifactRef | null;
  recap: string | null;
  recapSections: SessionRecap | null;
  // Why Libby cannot go on with this session until an admin fixes the AI
  // settings: its processing run's wait, else its world update's. While a
  // regeneration runs, this is that run's wait. Null once the session has
  // stalled: it is stuck, not on hold.
  waitingFor: SessionWaitReason | null;
  // How long the audio Libby still needs is kept (sessionAudioKept).
  audioKept: AudioKept | null;
  // Libby stopped partway through it, or through its regeneration, by the
  // failures page's rule for a stuck run (withStalls).
  stalled: boolean;
  // Libby stopped partway through its world update, by the failures page's
  // rule for a stuck one (withWorldStalls).
  worldStalled: boolean;
  // Why it may not be recording although its status says so (recordingDoubtSql).
  recordingDoubt: RecordingDoubt | null;
  // A later run working on a finished session, which stays done meanwhile.
  regeneration: SessionRegeneration | null;
  // Names in Who's who changed since the recap was written (always false
  // unless it's a room recording). While no regeneration runs, that means
  // Libby couldn't finish rewriting it.
  recapNamesBehind: boolean;
  // How many voices were left out in Who's who since the recap, and the
  // notes, were written, and whether another voice's name changed as well.
  recapLeftOut: number;
  recordLeftOut: number;
  // The same since the notes the world has of it; 0 when it has none.
  worldLeftOut: number;
  recapRenamed: boolean;
  // Either may hold what a left out voice said, so only this session's own
  // page shows them (notesHoldLeftOutSql).
  notesWithheld: boolean;
  // Its transcript has no lines, so Libby can't write its recap again
  // (startInferenceRegeneration).
  nothingToRecap: boolean;
  // Its current transcript has lines, so a page may call it safe.
  transcriptHasLines: boolean;
  // Every voice is left out in Who's who, so no line of the transcript shows.
  everyoneLeftOut: boolean;
  // A later session is in the world, so one that isn't there yet can't join.
  laterInWorld: boolean;
}

// A regeneration, re-transcription or failed-clip retry of a finished
// session. The session stays done with its current recap, title and
// transcript until the run publishes new ones; if the run fails, the session
// keeps them (see getFailedRegeneration).
export interface SessionRegeneration {
  kind: ProcessingRunKind;
  // The step the run is on: re-transcribing the clips (and stitching the
  // transcript together), or writing the recap and title.
  step: "transcribing" | "summarizing";
  startedAt: Date;
}

// The finished session's active run, for a select that left-joins
// processing_runs on sessionRegenerationJoin. Null when the session is not
// done or no run is active.
const sessionRegenerationJoin = and(
  eq(processingRuns.id, sessions.activeRunId),
  eq(sessions.status, "done"),
);
// Flat columns, since drizzle may null a nested object from a left join.
const regenerationColumns = {
  regenerationKind: processingRuns.kind,
  regenerationStep: sql<"transcribing" | "summarizing" | null>`case
    when ${processingRuns.status} in ('transcribing', 'aggregating') then 'transcribing'
    when ${processingRuns.status} in ('summarizing', 'recapping', 'titling') then 'summarizing'
  end`,
  regenerationStartedAt: processingRuns.createdAt,
};

function toRegeneration(row: {
  regenerationKind: ProcessingRunKind | null;
  regenerationStep: "transcribing" | "summarizing" | null;
  regenerationStartedAt: Date | null;
}): SessionRegeneration | null {
  const { regenerationKind: kind, regenerationStep: step, regenerationStartedAt } = row;
  if (!kind || !step || !regenerationStartedAt) return null;
  return { kind, step, startedAt: regenerationStartedAt };
}

// A session's wait for the DM's billing, or else for the AI settings, read in the same statement as the
// session: the active run's while one is processing it, else a pending world
// update's (the world update runs again after that run anyway). Read it with
// stallColumns and pass the rows through withStalls: a stalled session (as
// the failures page lists it stuck) is not on hold, even when its run was
// held before its job was lost, since nothing picks it back up until it is
// restarted. A world update's hold is read the same way, with
// worldStallColumns and withWorldStalls (the failures page's rule for a
// stuck world update).
function sessionWaitingFor() {
  return sql<SessionWaitReason | null>`case
    when ${sessions.activeRunId} is not null then
      (select coalesce(${runBillingWaitSql()}, ${processingRuns.waitingFor}) from ${processingRuns}
        where ${processingRuns.id} = ${sessions.activeRunId})
    else coalesce(${worldBillingWaitSql()},
      (select ${worldUpdates.waitingFor} from ${worldUpdates}
        where ${worldUpdates.sessionId} = ${sessions.id} and ${worldUpdates.status} = 'pending'))
  end`;
}

// What withStalls needs beside sessionWaitingFor: the active run, and whether
// it has stopped (stallSql). Only a quiet run that is held or finding
// speakers sends withStalls to pg-boss's job table, once a minute at most per
// run (lostHolds), whichever page asks. Built per query, not at import:
// stallSql reads RECORDING_STALL_MINUTES, and every service imports this
// package.
function stallColumns() {
  return { activeRunId: sessions.activeRunId, stall: stallSql() };
}

type SessionArtifactRow = typeof sessionArtifacts.$inferSelect;

export interface CampaignArtifactRefs extends SessionArtifactRefs {
  notesWithheld: boolean;
}

export interface SessionArtifactRefs {
  transcriptArtifact: SessionArtifactRef | null;
  detailedRecordArtifact: SessionArtifactRef | null;
  ledgerArtifact: SessionArtifactRef | null;
}

// A session's current artifacts by kind, from its session_artifacts rows.
function artifactRefs(artifacts: SessionArtifactRow[]): SessionArtifactRefs {
  const toRef = (kind: SessionArtifactKind): SessionArtifactRef | null => {
    const artifact = artifacts.find((candidate) => candidate.kind === kind);
    return artifact
      ? {
          id: artifact.id,
          kind,
          bucket: artifact.bucket,
          objectKey: artifact.objectKey,
          contentType: artifact.contentType,
          formatVersion: artifact.formatVersion,
          byteSize: artifact.byteSize,
          sha256: artifact.sha256,
        }
      : null;
  };
  return {
    transcriptArtifact: toRef("transcript"),
    detailedRecordArtifact: toRef("detailed_record"),
    ledgerArtifact: toRef("session_ledger"),
  };
}

// The current artifacts of several sessions of one campaign, in one query,
// keyed by session id. Sessions of other campaigns, and ids that are no
// session, are left out; a session with no artifacts maps to all nulls.
export async function getSessionArtifactRefs(
  campaignId: string,
  sessionIds: string[],
): Promise<Map<string, CampaignArtifactRefs>> {
  if (!sessionIds.length) return new Map();
  const rows = await db
    .select({
      sessionId: sessions.id,
      artifact: sessionArtifacts,
      notesWithheld: notesHoldLeftOutSql(),
    })
    .from(sessions)
    .leftJoin(
      sessionArtifacts,
      and(eq(sessionArtifacts.sessionId, sessions.id), eq(sessionArtifacts.isCurrent, true)),
    )
    .where(and(eq(sessions.campaignId, campaignId), inArray(sessions.id, sessionIds)));
  const bySession = new Map<string, SessionArtifactRow[]>();
  const withheld = new Set<string>();
  for (const { sessionId, artifact, notesWithheld } of rows) {
    if (notesWithheld) withheld.add(sessionId);
    const list = bySession.get(sessionId) ?? [];
    if (artifact) list.push(artifact);
    bySession.set(sessionId, list);
  }
  return new Map(
    [...bySession].map(([sessionId, list]) => [
      sessionId,
      { ...artifactRefs(list), notesWithheld: withheld.has(sessionId) },
    ]),
  );
}

export async function getSessionDetail(sessionId: string): Promise<SessionDetail | null> {
  const [[session], artifacts] = await Promise.all([
    db
      .select({
        id: sessions.id,
        campaignId: sessions.campaignId,
        title: sessions.title,
        status: sessions.status,
        startedAt: sessions.startedAt,
        endedAt: sessions.endedAt,
        recap: sessions.recap,
        recapSections: sessions.recapSections,
        waitingFor: sessionWaitingFor(),
        audioFrom: audioKeptFromSql(),
        recapNamesBehind: recapNamesBehindSql(),
        recapLeftOut: recapLeftOutSql(),
        recordLeftOut: ledgerLeftOutSql(),
        worldLeftOut: worldLeftOutSql(),
        recapRenamed: recapRenamedSql(),
        notesWithheld: notesHoldLeftOutSql(),
        nothingToRecap: nothingToRecapSql(),
        transcriptHasLines: transcriptHasLinesSql(),
        everyoneLeftOut: everyoneLeftOutSql(),
        laterInWorld: sql<boolean>`${laterSessionApplied}`,
        ...stallColumns(),
        ...worldStallColumns(),
        recordingDoubt: recordingDoubtSql(),
        ...regenerationColumns,
      })
      .from(sessions)
      .leftJoin(processingRuns, sessionRegenerationJoin)
      .where(eq(sessions.id, sessionId))
      .limit(1)
      .then(withStalls)
      .then(withWorldStalls),
    db
      .select()
      .from(sessionArtifacts)
      .where(and(eq(sessionArtifacts.sessionId, sessionId), eq(sessionArtifacts.isCurrent, true))),
  ]);
  if (!session) return null;

  const { transcriptArtifact, detailedRecordArtifact, ledgerArtifact } = artifactRefs(artifacts);

  const { regenerationKind, regenerationStep, regenerationStartedAt, audioFrom, ...row } = session;
  return {
    ...row,
    audioKept: sessionAudioKept(row.status, audioFrom),
    regeneration: toRegeneration({ regenerationKind, regenerationStep, regenerationStartedAt }),
    transcriptArtifact,
    detailedRecordArtifact,
    ledgerArtifact,
  };
}

// The error of a session's latest processing run: why a failed session
// failed. A failed run clears the session's activeRunId, so the newest run is
// the one that failed.
export async function getLatestRunError(sessionId: string): Promise<string | null> {
  const [run] = await db
    .select({ error: processingRuns.error })
    .from(processingRuns)
    .where(eq(processingRuns.sessionId, sessionId))
    .orderBy(desc(processingRuns.createdAt))
    .limit(1);
  return withoutParams(run?.error ?? null);
}

// getLatestRunError for several sessions at once, keyed by session id. A
// session with no run is left out.
export async function getLatestRunErrors(
  sessionIds: string[],
): Promise<Map<string, string | null>> {
  if (sessionIds.length === 0) return new Map();
  const runs = await db
    .selectDistinctOn([processingRuns.sessionId], {
      sessionId: processingRuns.sessionId,
      error: processingRuns.error,
    })
    .from(processingRuns)
    .where(inArray(processingRuns.sessionId, sessionIds))
    .orderBy(processingRuns.sessionId, desc(processingRuns.createdAt));
  return new Map(runs.map((run) => [run.sessionId, withoutParams(run.error)]));
}

export interface PreviousSessionNotes {
  title: string | null;
  startedAt: Date;
  recap: string | null;
  recapSections: SessionRecap | null;
}

// The most recent finished session in the same campaign that started before
// this one: its open threads and "where we left off" give the next session's
// inference the continuity a single transcript lacks. Without its recap while
// that may hold what a voice left out since said.
export async function getPreviousSessionNotes(
  sessionId: string,
): Promise<PreviousSessionNotes | null> {
  const current = db
    .select({ campaignId: sessions.campaignId, startedAt: sessions.startedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .as("current_session");
  const [previous] = await db
    .select({
      title: sessions.title,
      startedAt: sessions.startedAt,
      recap: sessions.recap,
      recapSections: sessions.recapSections,
      withheld: notesHoldLeftOutSql(),
    })
    .from(sessions)
    .innerJoin(
      current,
      and(eq(sessions.campaignId, current.campaignId), lt(sessions.startedAt, current.startedAt)),
    )
    .where(eq(sessions.status, "done"))
    .orderBy(desc(sessions.startedAt))
    .limit(1);
  if (!previous) return null;
  const { withheld, ...notes } = previous;
  return withheld ? { ...notes, recap: null, recapSections: null } : notes;
}

export interface FailedRegeneration {
  kind: ProcessingRunKind;
  error: string | null;
  finishedAt: Date | null;
}

// The newest run of a finished session when that run failed: a regeneration,
// re-transcription or retry that Libby couldn't finish. The session keeps the
// results of the run before it, so this is the only place the failure shows.
export async function getFailedRegeneration(sessionId: string): Promise<FailedRegeneration | null> {
  const [latest] = await db
    .select({
      kind: processingRuns.kind,
      status: processingRuns.status,
      error: processingRuns.error,
      finishedAt: processingRuns.finishedAt,
    })
    .from(processingRuns)
    .innerJoin(sessions, eq(sessions.id, processingRuns.sessionId))
    .where(and(eq(processingRuns.sessionId, sessionId), eq(sessions.status, "done")))
    .orderBy(desc(processingRuns.createdAt))
    .limit(1);
  if (latest?.status !== "failed") return null;
  return { kind: latest.kind, error: withoutParams(latest.error), finishedAt: latest.finishedAt };
}

// How many earlier titles the title prompt sees, so a new title doesn't
// repeat or echo a recent one.
export const EARLIER_TITLES_LIMIT = 5;

// The titles of the campaign's most recent sessions that started before this
// one, newest first. One statement: the session is read in a subquery.
export async function listEarlierSessionTitles(
  sessionId: string,
  limit = EARLIER_TITLES_LIMIT,
): Promise<string[]> {
  const current = db
    .select({ campaignId: sessions.campaignId, startedAt: sessions.startedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .as("current_session");
  const rows = await db
    .select({ title: sessions.title })
    .from(sessions)
    .innerJoin(
      current,
      and(eq(sessions.campaignId, current.campaignId), lt(sessions.startedAt, current.startedAt)),
    )
    .where(isNotNull(sessions.title))
    .orderBy(desc(sessions.startedAt))
    .limit(limit);
  return rows.flatMap((row) => (row.title ? [row.title] : []));
}

export interface SessionProgress {
  status: SessionStatus;
  waitingFor: SessionWaitReason | null;
  // How long the audio Libby still needs is kept (sessionAudioKept).
  audioKept: AudioKept | null;
  stalled: boolean;
  worldStalled: boolean;
  recordingDoubt: RecordingDoubt | null;
  regeneration: SessionRegeneration | null;
}

// What the live session page polls: the status, whether Libby is waiting for
// the AI settings, and a finished session's regeneration.
export async function getSessionProgress(sessionId: string): Promise<SessionProgress | null> {
  const [session] = await db
    .select({
      status: sessions.status,
      waitingFor: sessionWaitingFor(),
      audioFrom: audioKeptFromSql(),
      ...stallColumns(),
      ...worldStallColumns(),
      recordingDoubt: recordingDoubtSql(),
      ...regenerationColumns,
    })
    .from(sessions)
    .leftJoin(processingRuns, sessionRegenerationJoin)
    .where(eq(sessions.id, sessionId))
    .limit(1)
    .then(withStalls)
    .then(withWorldStalls);
  return session
    ? {
        status: session.status,
        waitingFor: session.waitingFor ?? null,
        audioKept: sessionAudioKept(session.status, session.audioFrom),
        stalled: session.stalled,
        worldStalled: session.worldStalled,
        recordingDoubt: session.recordingDoubt,
        regeneration: toRegeneration(session),
      }
    : null;
}

export interface AiSettingsWait {
  // "run" while the session is being processed, "world" while its world
  // update is held.
  stage: "run" | "world";
  sessionId: string;
  sessionTitle: string | null;
  sessionStatus: SessionStatus;
  sessionStartedAt: Date;
  // The session's place in its campaign, oldest first, for untitled sessions.
  sessionNumber: number;
  campaignId: string;
  campaignName: string;
  reason: HoldReason;
  // "settings" waits for an admin to fix the AI settings; "outage" waits for
  // a provider Libby cannot reach to answer again (see listAiOutages); "busy"
  // waits for a provider that keeps answering 429 Too Many Requests to have
  // room again (see listAiBusy); "slow" waits for a provider that answered
  // too slowly, sent again a minute later (see listAiSlowHolds). Busy and
  // slow work wait under the same reasons.
  // "storage" waits for the object storage, or hasn't tried again since it came
  // back (see listStorageOutages); "storage-object" waits for one object that
  // the storage doesn't give or take though it answers otherwise.
  cause: "settings" | "outage" | "busy" | "slow" | "storage" | "storage-object";
  // The step a held run is at. Absent for a world update.
  step?: ProcessingRunStatus;
  // For a slow hold, when its work is sent again: null while it is being
  // sent. Absent for other holds.
  resendAt?: Date | null;
  // The provider's details, for admins: which provider and model said what.
  detail: string | null;
  since: Date | null;
}

// A session's place in its campaign, oldest first: the number the campaign
// page and listWorldSessions give it.
function sessionNumber() {
  return sql<number>`(select count(*)::int from ${sessions} earlier
    where earlier.campaign_id = ${sessions.campaignId}
      and (earlier.started_at, earlier.id) <= (${sessions.startedAt}, ${sessions.id}))`;
}

// Every session Libby is holding, for the AI settings, a provider outage or a
// busy provider, oldest wait first, for an admin failures view.
export async function listAiSettingsWaits(): Promise<AiSettingsWait[]> {
  const [runs, world, slowHolds] = await Promise.all([
    db
      .select({
        sessionId: sessions.id,
        sessionTitle: sessions.title,
        sessionStatus: sessions.status,
        sessionStartedAt: sessions.startedAt,
        sessionNumber: sessionNumber(),
        campaignId: campaigns.id,
        campaignName: campaigns.name,
        reason: processingRuns.waitingFor,
        step: processingRuns.status,
        forOutage: heldForOutageSql(processingRuns.updatedAt, processingRuns.waitingReasonSince),
        detail: processingRuns.error,
        since:
          sql<Date | null>`coalesce(${processingRuns.waitingReasonSince}, ${processingRuns.waitingSince})`.mapWith(
            processingRuns.waitingSince,
          ),
      })
      .from(processingRuns)
      .innerJoin(sessions, eq(sessions.activeRunId, processingRuns.id))
      .innerJoin(campaigns, eq(campaigns.id, sessions.campaignId))
      .where(isNotNull(processingRuns.waitingFor)),
    db
      .select({
        sessionId: sessions.id,
        sessionTitle: sessions.title,
        sessionStatus: sessions.status,
        sessionStartedAt: sessions.startedAt,
        sessionNumber: sessionNumber(),
        campaignId: campaigns.id,
        campaignName: campaigns.name,
        reason: worldUpdates.waitingFor,
        forOutage: heldForOutageSql(worldUpdates.updatedAt, worldUpdates.waitingReasonSince),
        detail: worldUpdates.error,
        since:
          sql<Date | null>`coalesce(${worldUpdates.waitingReasonSince}, ${worldUpdates.waitingSince})`.mapWith(
            worldUpdates.waitingSince,
          ),
      })
      .from(worldUpdates)
      .innerJoin(sessions, eq(sessions.id, worldUpdates.sessionId))
      .innerJoin(campaigns, eq(campaigns.id, worldUpdates.campaignId))
      .where(and(isNotNull(worldUpdates.waitingFor), eq(worldUpdates.status, "pending"))),
    listAiSlowHolds(),
  ]);
  const slow = new Map(slowHolds.map((hold) => [`${hold.stage}:${hold.sessionId}`, hold]));
  return [
    ...runs.map((row) => ({ ...row, stage: "run" as const, reason: row.reason! })),
    ...world.map((row) => ({ ...row, stage: "world" as const, reason: row.reason! })),
  ]
    .map(({ forOutage, ...row }): AiSettingsWait => {
      if (isAiOutageWait(row.reason)) return { ...row, cause: "outage" };
      if (row.reason === STORAGE_WAIT_REASON) {
        return { ...row, cause: forOutage ? "storage" : "storage-object" };
      }
      if (!isAiBusyWait(row.reason)) return { ...row, cause: "settings" };
      const hold = slow.get(`${row.stage}:${row.sessionId}`);
      return hold ? { ...row, cause: "slow", resendAt: hold.resendAt } : { ...row, cause: "busy" };
    })
    .toSorted((a, b) => (a.since?.getTime() ?? 0) - (b.since?.getTime() ?? 0));
}
