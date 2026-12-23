import { getVoiceConnection } from "@discordjs/voice";
import type { Client, Guild, VoiceBasedChannel } from "discord.js";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  failProcessingRun,
  getClosedSessionDirs,
  getRecoverableSessionsForGuild,
  type RecoverableSession,
  type RecoverableSessionStatus,
} from "@rainbot/db";
import { beginSessionShutdown, finishSessionShutdown } from "@rainbot/worker";
import { attachRecordingSession } from "./session.ts";
import { addUnfinishedShutdown, getActiveSession, removeUnfinishedShutdown } from "./recording.ts";
import { busyClips, removeSavedClips, saveUnsavedClips } from "./clip-files.ts";
import { closeRecordingNotice } from "./recording-notice.ts";
import { recordingsDir } from "./recordings-dir.ts";

// A session whose recovery throws is retried in the background with backoff,
// so a database or storage outage at startup doesn't lose it and doesn't hold
// up the other sessions. Once every retry has failed its run is marked failed,
// so later startups don't hit the same error and crash-loop the bot for every
// guild. If not even that can be written, the database is down: the session is
// closed later (closeLater).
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
}

async function closeRecoveredSession(
  bot: Client,
  sessionId: string,
  runId: string,
  status: RecoverableSessionStatus,
  sessionDir: string,
): Promise<void> {
  if (status === "recording") await beginSessionShutdown(sessionId, runId);
  try {
    await finishSessionShutdown(sessionId, runId);
  } finally {
    await removeSavedClips(sessionId, sessionDir);
  }
  // Nothing has recorded since the crash, and when it stopped isn't known.
  await closeRecordingNotice(bot, runId);
}

async function recoverSession(
  bot: Client,
  guild: Guild,
  session: RecoverableSession,
  state: RecoveryState,
): Promise<void> {
  // saveUnsavedClips handles each clip's own errors; a clip that still can't
  // be saved keeps its file and doesn't stop the session's recovery.
  const segmentCount = await saveUnsavedClips(session.id, session.runId, session.sessionDir);
  const close = () =>
    closeRecoveredSession(bot, session.id, session.runId, session.status, session.sessionDir);

  if (session.status === "closing") {
    console.log(`[recovery] completing shutdown for session ${session.id}`);
    await close();
    return;
  }
  if (state.endInsteadOfResume) {
    console.log(`[recovery] ending session ${session.id} after it could not be resumed`);
    await close();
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
    );
  } catch (error) {
    console.error(`[recovery] could not resume session ${session.id}, ending it:`, error);
    state.endInsteadOfResume = true;
    // A session that got as far as registering itself owns its shutdown.
    const attached = getActiveSession(guild.id);
    if (attached) {
      await attached.end();
      return;
    }
    getVoiceConnection(guild.id)?.destroy();
    await close();
  }
}

// Hands a session recovery gave up on, but could not mark failed, to /stop and
// unsaved-clips.ts, which call this until the session is closed or marked
// failed. By then the game has moved on, so it only saves what was recorded
// and never joins voice.
function closeLater(
  bot: Client,
  guildId: string,
  session: RecoverableSession,
): () => Promise<void> {
  const { id, runId, sessionDir } = session;
  const close = async () => {
    try {
      await saveUnsavedClips(id, runId, sessionDir, { skip: busyClips });
      await closeRecoveredSession(bot, id, runId, "recording", sessionDir);
    } catch (error) {
      await failUnrecovered(session, error);
    }
    removeUnfinishedShutdown(guildId, finish);
  };
  let closing: Promise<void> | null = null;
  const finish = () => (closing ??= close().finally(() => (closing = null)));
  addUnfinishedShutdown(guildId, finish);
  return finish;
}

// The same for a guild whose sessions could not even be listed at startup.
// Only sessions from before this startup are closed: a later one is a new
// recording.
function closeGuildLater(bot: Client, guildId: string, startup: Date): void {
  let closing: Promise<void> | null = null;
  const close = async () => {
    const sessions = await getRecoverableSessionsForGuild(guildId);
    removeUnfinishedShutdown(guildId, finish);
    const left = sessions.filter((session) => session.startedAt < startup);
    await Promise.all(left.map((session) => closeLater(bot, guildId, session)()));
  };
  const finish = () => (closing ??= close().finally(() => (closing = null)));
  addUnfinishedShutdown(guildId, finish);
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
    await failUnrecovered(session, lastError);
  } catch (error) {
    console.error(
      `[recovery] could not mark session ${session.id} (run ${session.runId}) failed, closing it later:`,
      error,
    );
    closeLater(bot, guild.id, session);
  }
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
      await saveUnsavedClips(session.id, null, session.sessionDir);
      await removeSavedClips(session.id, session.sessionDir);
    } catch (error) {
      console.error(`[recovery] could not clear clips of closed session ${session.id}:`, error);
    }
  }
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
  const retries: Promise<void>[] = [];

  for (const [guildId, guild] of bot.guilds.cache) {
    const closed = await listClosedSessionDirs(guildId, root);
    if (closed.length) retries.push(clearClosedSessionClips(closed));
    let sessions: RecoverableSession[];
    try {
      sessions = await getRecoverableSessionsForGuild(guildId);
    } catch (error) {
      console.error(`[recovery] could not load sessions for guild ${guildId}:`, error);
      closeGuildLater(bot, guildId, startup);
      continue;
    }
    for (const session of sessions) {
      const state: RecoveryState = { endInsteadOfResume: false };
      try {
        await recoverSession(bot, guild, session, state);
      } catch (error) {
        logFailure(session, guildId, `1/${retryDelaysMs.length + 1}`, error);
        retries.push(retrySession(bot, guild, session, state, error, retryDelaysMs));
      }
    }
  }

  return { retries: Promise.all(retries).then(() => undefined) };
}
