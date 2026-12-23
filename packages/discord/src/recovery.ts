import { getVoiceConnection } from "@discordjs/voice";
import type { Client, Guild, VoiceBasedChannel } from "discord.js";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  failProcessingRun,
  getClosedSessionDirs,
  getRecoverableSessionsForGuild,
  isDatabaseUnreachable,
  type RecoverableSession,
  type RecoverableSessionStatus,
} from "@rainbot/db";
import { beginSessionShutdown, finishSessionShutdown } from "@rainbot/worker";
import { attachRecordingSession } from "./session.ts";
import {
  addUnfinishedShutdown,
  type FinishShutdown,
  getActiveSession,
  getActiveSessions,
  removeUnfinishedShutdown,
  type ShutdownResult,
} from "./recording.ts";
import { checkRecordingControl } from "./commands/recording-control.ts";
import { beginRecovery, endRecovery, rememberStops } from "./pending-recovery.ts";
import { postNotResumed } from "./recovery-notice.ts";
import {
  busyClips,
  finishRemovingClips,
  removeSavedClips,
  saveUnsavedClips,
  uploadsLeft,
} from "./clip-files.ts";
import { readRemovedClips } from "./removed-clips.ts";
import { clearDeletedSessions } from "./deleted-sessions.ts";
import { recordingsDir } from "./recordings-dir.ts";
import { readStopOutcome, type StopOutcome } from "./stop-outcome.ts";
import { outcomeAfterUploads, reportOutcome } from "./stop-report.ts";

// A session whose recovery throws is retried in the background with backoff,
// so a database or storage outage at startup doesn't lose it and doesn't hold
// up the other sessions. Once every retry has failed its run is marked failed,
// so later startups don't hit the same error and crash-loop the bot for every
// guild. If the database is down for that too, the session is closed later
// (closeLater). A guild whose sessions can't be listed is tried again on the
// same schedule.
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];

export interface RecoverSessionsOptions {
  retryDelaysMs?: readonly number[];
  recordingsDir?: string;
}

export interface RecoveryResult {
  // Settles once every background retry, and the clearing of clips left for
  // closed sessions, has finished. Never rejects.
  retries: Promise<void>;
}

interface RecoveryState {
  // Set once attaching to voice has failed: later attempts end the session
  // instead of joining voice again.
  endInsteadOfResume: boolean;
  // Set once someone who may stop the session asked for that, or removed Libby
  // from voice, since the restart.
  stopAsked: boolean;
  // Asks whether that happened, also about what came in since the last time.
  checkStopAsked: (session: RecoverableSession) => Promise<boolean>;
}

function newRecoveryState(guildId: string): RecoveryState {
  const stopWasAsked = rememberStops(guildId);
  return {
    endInsteadOfResume: false,
    stopAsked: false,
    checkStopAsked: (session) =>
      stopWasAsked(
        session.id,
        async (userId) => (await checkRecordingControl(userId, session.campaignId, "stop")).allowed,
      ),
  };
}

// Says that the restart ended the recording, unless someone asked for that.
// Never rejects.
async function explainEnd(
  bot: Client,
  guildId: string,
  session: RecoverableSession,
  state: RecoveryState,
): Promise<void> {
  try {
    state.stopAsked ||= await state.checkStopAsked(session);
  } catch (error) {
    console.error(`[recovery] could not check who stopped session ${session.id}:`, error);
  }
  if (!state.stopAsked) await postNotResumed(bot, guildId, session);
}

async function closeRecoveredSession(
  bot: Client,
  sessionId: string,
  runId: string,
  status: RecoverableSessionStatus,
  sessionDir: string,
): Promise<StopOutcome> {
  if (status === "recording") await beginSessionShutdown(sessionId, runId);
  await finishRemovingClips(sessionId, sessionDir);
  try {
    await finishSessionShutdown(sessionId, runId);
  } finally {
    // The session is closed whatever becomes of its files, which
    // unsaved-clips.ts clears later.
    await removeSavedClips(sessionId, sessionDir).catch((error: unknown) =>
      console.error(`[recovery] could not clear the clips of session ${sessionId}:`, error),
    );
  }
  // Nothing has recorded since the crash, and when it stopped isn't known.
  const left = uploadsLeft(sessionId);
  const outcome = await readStopOutcome(sessionId, sessionDir);
  await reportOutcome(bot, { runId, sessionId }, outcome);
  void outcomeAfterUploads(left, sessionId, sessionDir).then(async (final) => {
    if (final) await reportOutcome(bot, { runId, sessionId }, final);
  });
  return outcome;
}

async function recoverSession(
  bot: Client,
  guild: Guild,
  session: RecoverableSession,
  state: RecoveryState,
): Promise<void> {
  // Trouble with the clips must not keep Libby out of voice: they are tried
  // again when the session ends. It must not close without them, though.
  let clipsError: unknown;
  const segmentCount = await saveUnsavedClips(session.id, session.runId, session.sessionDir).catch(
    (error: unknown) => {
      console.error(`[recovery] could not save the clips of session ${session.id}:`, error);
      clipsError = error;
      return 0;
    },
  );
  const close = async () => {
    if (clipsError) throw clipsError;
    await closeRecoveredSession(bot, session.id, session.runId, session.status, session.sessionDir);
  };

  if (session.status === "closing") {
    console.log(`[recovery] completing shutdown for session ${session.id}`);
    await close();
    return;
  }
  if (readRemovedClips(session.sessionDir)) {
    // It was ending when the last process died, on an empty channel or among
    // people who weren't in the session. Nobody is told that the restart did it.
    console.log(`[recovery] ending session ${session.id}, which was ending before the restart`);
    state.stopAsked = true;
    await close();
    return;
  }
  if (state.endInsteadOfResume) {
    console.log(`[recovery] ending session ${session.id} after it could not be resumed`);
    await close();
    await explainEnd(bot, guild.id, session, state);
    return;
  }

  const channel = guild.channels.cache.get(session.channelId);
  if (!channel?.isVoiceBased()) {
    console.log(`[recovery] channel ${session.channelId} not found, ending session`);
    await close();
    return;
  }

  const voiceChannel = channel as VoiceBasedChannel;
  const humanCount = [...voiceChannel.members.values()].filter((member) => !member.user.bot).length;
  if (humanCount === 0) {
    console.log(`[recovery] channel empty for session ${session.id}, ending session`);
    await close();
    return;
  }

  // A retry comes long after the session was listed. It may have been closed
  // since (from the failures page), and another recording started.
  const current = (await getRecoverableSessionsForGuild(guild.id)).find(
    ({ id, runId }) => id === session.id && runId === session.runId,
  );
  if (!current) {
    console.log(`[recovery] session ${session.id} was closed meanwhile`);
    return;
  }
  if (current.status !== "recording") {
    console.log(`[recovery] completing shutdown for session ${session.id}`);
    await close();
    return;
  }

  // The last things before rejoining: nothing may come between.
  state.stopAsked ||= await state.checkStopAsked(session);
  if (state.stopAsked) {
    console.log(`[recovery] ending session ${session.id}, stopped since the restart`);
    await close();
    return;
  }

  const live = getActiveSession(guild.id);
  if (live) {
    console.log(`[recovery] ending session ${session.id}: ${live.sessionId} is being recorded`);
    if (live.sessionId !== session.id) await close();
    return;
  }

  console.log(`[recovery] resuming session ${session.id} in guild ${guild.id}`);
  try {
    attachRecordingSession(
      bot,
      voiceChannel,
      guild.id,
      session.channelId,
      session.id,
      session.runId,
      session.sessionDir,
      session.campaignId,
      segmentCount,
      session.startedAt,
      true,
    );
  } catch (error) {
    console.error(`[recovery] could not resume session ${session.id}, ending it:`, error);
    state.endInsteadOfResume = true;
    // A session that got as far as registering itself owns its shutdown.
    const attached = getActiveSession(guild.id);
    if (attached) {
      await attached.end();
    } else {
      getVoiceConnection(guild.id)?.destroy();
      await close();
    }
    await explainEnd(bot, guild.id, session, state);
  }
}

// How many passes must fail on the session itself before it is marked failed,
// and how far apart, so pressing /stop a few times doesn't count as several.
const CLOSE_FAILURES = 3;
const CLOSE_FAILURE_INTERVAL_MS = 60_000;

// Hands a session recovery gave up on, but did not mark failed, to /stop and
// unsaved-clips.ts, which call this until the session is closed. By then the
// game has moved on, so it only saves what was recorded and never joins voice.
// A session that keeps failing though the database answers is marked failed.
function closeLater(
  bot: Client,
  guildId: string,
  session: RecoverableSession,
  state: RecoveryState,
): FinishShutdown {
  const { id, runId, sessionDir } = session;
  let failures = 0;
  let lastFailure = -Infinity;
  const close = async (): Promise<ShutdownResult> => {
    let outcome: StopOutcome;
    try {
      await saveUnsavedClips(id, runId, sessionDir, { skip: busyClips });
      outcome = await closeRecoveredSession(bot, id, runId, "recording", sessionDir);
    } catch (error) {
      if (!isDatabaseUnreachable(error) && Date.now() - lastFailure >= CLOSE_FAILURE_INTERVAL_MS) {
        failures++;
        lastFailure = Date.now();
      }
      if (failures < CLOSE_FAILURES || isDatabaseUnreachable(error)) throw error;
      await failUnrecovered(session, error);
      await reportOutcome(bot, { runId, sessionId: id }, "failed");
      outcome = "failed";
    }
    await explainEnd(bot, guildId, session, state);
    return { outcome, sessionId: id };
  };
  return registerUnfinished(guildId, state, close);
}

// The same for a guild whose sessions could not be listed all this time.
function closeGuildLater(bot: Client, guildId: string, startup: Date): void {
  // Keeps what people asked for while the sessions couldn't be listed.
  const state = newRecoveryState(guildId);
  const finish = registerUnfinished(guildId, state, async () => {
    let left: RecoverableSession[];
    try {
      left = await listSessionsBefore(guildId, startup);
    } catch (error) {
      console.error(`[recovery] still could not load sessions for guild ${guildId}:`, error);
      return { outcome: "unlisted" };
    }
    // Each is registered by itself from here on.
    removeUnfinishedShutdown(guildId, finish);
    const closing = left.map((session) => closeLater(bot, guildId, session, { ...state })());
    const [first, ...others] = await Promise.all(closing);
    if (!first) return { outcome: "nothing-open" };
    // Several at once: no one of them stands for the others.
    return others.length ? { outcome: "unknown", sessionId: left[0]!.id } : first;
  });
  finish.unsure = true;
}

// Registers close until it has settled the matter, for callers that may
// overlap.
function registerUnfinished(
  guildId: string,
  state: RecoveryState,
  close: () => Promise<ShutdownResult>,
): FinishShutdown {
  let closing: Promise<ShutdownResult> | null = null;
  const finish: FinishShutdown = (stopAsked = false) => {
    if (stopAsked) state.stopAsked = true;
    return (closing ??= close()
      .then((result) => {
        if (result.outcome !== "unlisted") removeUnfinishedShutdown(guildId, finish);
        return result;
      })
      .finally(() => (closing = null)));
  };
  addUnfinishedShutdown(guildId, finish);
  return finish;
}

// The guild's open sessions that this process isn't recording itself.
async function listLeftSessions(guildId: string): Promise<RecoverableSession[]> {
  const sessions = await getRecoverableSessionsForGuild(guildId);
  const live = new Set(getActiveSessions().map(({ sessionId }) => sessionId));
  return sessions.filter(({ id }) => !live.has(id));
}

// Only those from before this startup: a later one is a new recording. Their
// start is the database's clock, so a live one is told apart by itself too.
async function listSessionsBefore(guildId: string, startup: Date): Promise<RecoverableSession[]> {
  return (await listLeftSessions(guildId)).filter(({ startedAt }) => startedAt < startup);
}

async function failUnrecovered(session: RecoverableSession, error: unknown): Promise<void> {
  await failProcessingRun(
    session.runId,
    `Session could not be recovered after a restart: ${errorMessage(error)}`,
  );
  console.error(
    `[recovery] gave up on session ${session.id} (run ${session.runId}) and marked it failed; ` +
      `any clips not yet uploaded remain in ${session.sessionDir}`,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logFailure(session: RecoverableSession, guildId: string, attempt: string, error: unknown) {
  console.error(
    `[recovery] attempt ${attempt} failed for session ${session.id} (run ${session.runId}, guild ${guildId}):`,
    error,
  );
}

// Never rejects. Runs after the first attempt failed.
async function retrySession(
  bot: Client,
  guild: Guild,
  session: RecoverableSession,
  state: RecoveryState,
  firstError: unknown,
  retryDelaysMs: readonly number[],
): Promise<void> {
  const attempts = retryDelaysMs.length + 1;
  let lastError = firstError;
  for (const [index, delayMs] of retryDelaysMs.entries()) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    try {
      await recoverSession(bot, guild, session, state);
      console.log(`[recovery] recovered session ${session.id} on attempt ${index + 2}`);
      return;
    } catch (error) {
      lastError = error;
      logFailure(session, guild.id, `${index + 2}/${attempts}`, error);
    }
  }

  try {
    // Nothing is wrong with the session itself while the database is away.
    if (isDatabaseUnreachable(lastError)) throw lastError;
    await failUnrecovered(session, lastError);
    await reportOutcome(bot, { runId: session.runId, sessionId: session.id }, "failed");
  } catch (error) {
    console.error(
      `[recovery] could not recover session ${session.id} (run ${session.runId}), closing it later:`,
      error,
    );
    closeLater(bot, guild.id, session, state);
    return;
  }
  await explainEnd(bot, guild.id, session, state);
}

// Clips left on disk for the guild's sessions that closed while the bot was
// away (stopped from the failures page, or given up on by recovery). Listed
// before the guild's own sessions are recovered, so a session recovery closes
// meanwhile is left to recovery. Only sessions whose row says they no longer
// record are listed.
async function listClosedSessionDirs(
  guildId: string,
  root: string,
): Promise<{ id: string; sessionDir: string }[]> {
  try {
    const names = await readdir(path.join(root, guildId)).catch(() => []);
    return await getClosedSessionDirs(guildId, names);
  } catch (error) {
    console.error(`[recovery] could not list clips of closed sessions in ${guildId}:`, error);
    return [];
  }
}

// Each leftover clip is saved if its session can still use it, and otherwise
// deleted with its upload; the session's directory goes once it is empty.
// Never rejects.
async function clearClosedSessionClips(
  sessions: readonly { id: string; sessionDir: string }[],
): Promise<void> {
  for (const session of sessions) {
    try {
      await finishRemovingClips(session.id, session.sessionDir);
      await saveUnsavedClips(session.id, null, session.sessionDir);
      await removeSavedClips(session.id, session.sessionDir);
    } catch (error) {
      console.error(`[recovery] could not clear clips of closed session ${session.id}:`, error);
    }
  }
}

// One attempt at each session. Resolves to the background retries of those
// that failed. Never rejects.
async function recoverGuildSessions(
  bot: Client,
  guild: Guild,
  sessions: readonly RecoverableSession[],
  retryDelaysMs: readonly number[],
): Promise<Promise<void>[]> {
  const retries: Promise<void>[] = [];
  for (const session of sessions) {
    const state = newRecoveryState(guild.id);
    try {
      await recoverSession(bot, guild, session, state);
    } catch (error) {
      logFailure(session, guild.id, `1/${retryDelaysMs.length + 1}`, error);
      retries.push(retrySession(bot, guild, session, state, error, retryDelaysMs));
    }
  }
  return retries;
}

// For a guild whose sessions could not be listed: lists them again after each
// delay, then recovers them as usual. Never rejects.
async function retryGuild(
  bot: Client,
  guild: Guild,
  startup: Date,
  retryDelaysMs: readonly number[],
): Promise<void> {
  for (const delayMs of retryDelaysMs) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    let sessions: RecoverableSession[];
    try {
      sessions = await listSessionsBefore(guild.id, startup);
    } catch (error) {
      console.error(`[recovery] could not load sessions for guild ${guild.id}:`, error);
      continue;
    }
    await Promise.all(await recoverGuildSessions(bot, guild, sessions, retryDelaysMs));
    return;
  }
  closeGuildLater(bot, guild.id, startup);
}

// Never rejects, so one bad session or guild can't stop the bot from starting.
// Each session gets one attempt before this resolves; sessions that fail are
// retried in the background (see `retries`).
export async function recoverSessions(
  bot: Client,
  {
    retryDelaysMs = RETRY_DELAYS_MS,
    recordingsDir: root = recordingsDir(),
  }: RecoverSessionsOptions = {},
): Promise<RecoveryResult> {
  console.log("Recovering active sessions from Postgres.");
  const startup = new Date();
  const retries: Promise<void>[] = [clearDeletedSessions(root)];

  // Commands already work, so a /stop from here on is remembered.
  beginRecovery(bot);
  // What is left to do for a guild; until then Libby may still rejoin voice.
  const finishInBackground = (guildId: string, work: Promise<unknown>) => {
    retries.push(work.then(() => endRecovery(guildId)));
  };

  for (const [guildId, guild] of bot.guilds.cache) {
    const closed = await listClosedSessionDirs(guildId, root);
    if (closed.length) retries.push(clearClosedSessionClips(closed));
    let sessions: RecoverableSession[];
    try {
      sessions = await listLeftSessions(guildId);
    } catch (error) {
      console.error(`[recovery] could not load sessions for guild ${guildId}:`, error);
      finishInBackground(guildId, retryGuild(bot, guild, startup, retryDelaysMs));
      continue;
    }
    const failed = await recoverGuildSessions(bot, guild, sessions, retryDelaysMs);
    if (failed.length) finishInBackground(guildId, Promise.all(failed));
    else endRecovery(guildId);
  }

  return { retries: Promise.all(retries).then(() => undefined) };
}
