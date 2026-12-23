import { getVoiceConnection } from "@discordjs/voice";
import { Events, type Client, type Guild, type VoiceBasedChannel } from "discord.js";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  failProcessingRun,
  getClosedSessionDirs,
  getRecoverableSessionsForGuild,
  getSessionPeople,
  isDatabaseUnreachable,
  settleNoSpeechNotice,
  type RecoverableSession,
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
  wasStartedHere,
} from "./recording.ts";
import { checkRecordingControl } from "./commands/recording-control.ts";
import {
  beginRecovery,
  endRecovery,
  firstTryDone,
  keepTrying,
  lastShownIn,
  noteClosed,
  rememberStops,
} from "./pending-recovery.ts";
import { postNotResumed } from "./recovery-notice.ts";
import {
  busyClips,
  finishRemovingClips,
  removeSavedClips,
  saveUnsavedClips,
  uploadsLeft,
} from "./clip-files.ts";
import { forgetFailedStart } from "./failed-start.ts";
import { clearDeletedSessions } from "./deleted-sessions.ts";
import { createShutdownFailures } from "./shutdown-failures.ts";
import { recordingsDir } from "./recordings-dir.ts";
import {
  forgetStopAskers,
  markStopped,
  readStopAskers,
  recordingHadEnded,
  removeStopNotes,
} from "./stop-mark.ts";
import { readStopOutcome, type StopOutcome } from "./stop-outcome.ts";
import { outcomeAfterUploads, reportOutcome } from "./stop-report.ts";
import { DEFAULT_VOICE_CONNECTION_TIMINGS } from "./voice-connection.ts";

// A session whose recovery throws is retried in the background,
// so a database or storage outage at startup doesn't lose it and doesn't hold
// up the other sessions. Once every retry has failed its run is marked failed,
// so later startups don't hit the same error and crash-loop the bot for every
// guild. If the database is down for that too, the session is closed later
// (closeLater). A guild whose sessions can't be listed is tried again on the
// same schedule.
// Close together, since nothing records and /start is refused meanwhile, and
// for about 13 minutes in all. /start, /stop and the Stop button bring the next
// try forward (tryRecoveryNow).
const RETRY_DELAYS_MS: readonly number[] = [5_000, ...Array.from({ length: 25 }, () => 30_000)];

// As long as a live session waits for its lost voice connection: people in the
// channel this long after the last sign of life are not taken for the same
// session.
const MAX_AWAY_MS = DEFAULT_VOICE_CONNECTION_TIMINGS.maxOutageMs;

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
  // Who asked an earlier process for that, by session.
  askers: Map<string, string[]>;
  // Asks whether that happened, also about what came in since the last time.
  checkStopAsked: (session: RecoverableSession) => Promise<boolean>;
}

function newRecoveryState(guildId: string): RecoveryState {
  const stopWasAsked = rememberStops(guildId);
  const askers: RecoveryState["askers"] = new Map();
  return {
    endInsteadOfResume: false,
    stopAsked: false,
    askers,
    checkStopAsked: async (session) => {
      const mayStop = async (userId: string) =>
        (await checkRecordingControl(userId, session.campaignId, "stop")).allowed;
      for (const userId of askers.get(session.id) ?? []) if (await mayStop(userId)) return true;
      // Last, as it also hears of those who ask meanwhile.
      return stopWasAsked(session.id, mayStop);
    },
  };
}

// Another restart must not resume a session recovery has decided to end. When
// it stopped recording isn't known.
function markEnded(session: RecoverableSession, state: RecoveryState): void {
  if (session.status === "closing") return;
  markStopped(session.sessionDir, null, { unexplained: !state.stopAsked });
}

// Read before the session is closed, which deletes the note of them. Throws when
// the disk fails to say, which may pass: Libby must not join voice until then.
function rememberAskers({ id, sessionDir }: RecoverableSession, state: RecoveryState): void {
  if (!state.askers.has(id)) state.askers.set(id, readStopAskers(sessionDir));
}

// Closing a session doesn't wait for what a note on disk says.
function ifReadable<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    console.error("[recovery] could not read a note of a stop:", error);
    return null;
  }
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
  session: RecoverableSession,
): Promise<StopOutcome> {
  const { id: sessionId, runId, status, sessionDir } = session;
  const ended = ifReadable(() => recordingHadEnded(sessionDir, runId));
  const stoppedAt = ended?.stoppedAt ?? undefined;
  if (status === "recording") await beginSessionShutdown(sessionId, runId);
  const doubtful = await finishRemovingClips(sessionId, sessionDir);
  // Nobody was recorded, so "didn't hear anyone speak" would only confuse.
  const neverStarted = ended?.startFailed;
  if (neverStarted) await settleNoSpeechNotice(sessionId);
  try {
    await finishSessionShutdown(sessionId, runId, stoppedAt);
    removeStopNotes(sessionDir);
  } finally {
    // The session is closed whatever becomes of its files, which
    // unsaved-clips.ts clears later.
    await removeSavedClips(sessionId, sessionDir).catch((error: unknown) =>
      console.error(`[recovery] could not clear the clips of session ${sessionId}:`, error),
    );
  }
  if (neverStarted) forgetFailedStart(sessionDir);
  // Nothing has recorded since the crash. When it stopped is known only if
  // someone stopped it before.
  const durationMs = stoppedAt && stoppedAt.getTime() - session.startedAt.getTime();
  const left = uploadsLeft(sessionId);
  const heard = { restarted: true, doubtful };
  const outcome = await readStopOutcome(sessionId, sessionDir, heard);
  await reportOutcome(bot, { runId, sessionId }, outcome, { durationMs });
  void outcomeAfterUploads(left, sessionId, sessionDir, heard).then(async (final) => {
    if (final) await reportOutcome(bot, { runId, sessionId }, final, { durationMs });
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
    ifReadable(() => rememberAskers(session, state));
    markEnded(session, state);
    if (clipsError) throw clipsError;
    const outcome = await closeRecoveredSession(bot, session);
    noteClosed(guild.id, { sessionId: session.id, outcome });
  };

  if (session.status === "closing") {
    console.log(`[recovery] completing shutdown for session ${session.id}`);
    await close();
    return;
  }
  if (state.endInsteadOfResume) {
    console.log(`[recovery] ending session ${session.id} after it could not be resumed`);
    await close();
    await explainEnd(bot, guild.id, session, state);
    return;
  }
  // Never recorded again, whatever its row says. Tried again later when the disk
  // can't say.
  const ended = recordingHadEnded(session.sessionDir, session.runId);
  if (ended) {
    state.stopAsked ||= !ended.unexplained;
    console.log(`[recovery] the recording of session ${session.id} had ended, closing it`);
    await close();
    await explainEnd(bot, guild.id, session, state);
    return;
  }
  rememberAskers(session, state);

  const channel = guild.channels.cache.get(session.channelId);
  if (!channel?.isVoiceBased()) {
    console.log(`[recovery] channel ${session.channelId} not found, ending session`);
    await close();
    return;
  }

  const voiceChannel = channel as VoiceBasedChannel;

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

  // A clip is a sign of life too: while the database is away no beat arrives,
  // and those on disk were registered above.
  const { lastClipAt } = await getSessionPeople(session.id);
  const awaySince = Math.max(
    session.startedAt.getTime(),
    session.lastHeartbeatAt?.getTime() ?? 0,
    lastClipAt?.getTime() ?? 0,
  );
  if (Date.now() - awaySince >= MAX_AWAY_MS) {
    console.log(`[recovery] ending session ${session.id}: it was away for too long`);
    await close();
    await explainEnd(bot, guild.id, session, state);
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

  // Also when everyone has left: an empty channel gets the same grace period as
  // in a session that was never interrupted.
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
    forgetStopAskers(session.sessionDir);
  } catch (error) {
    console.error(`[recovery] could not resume session ${session.id}, ending it:`, error);
    state.endInsteadOfResume = true;
    // A session that got as far as registering itself owns its shutdown.
    const attached = getActiveSession(guild.id);
    if (attached) {
      noteClosed(guild.id, { sessionId: session.id, outcome: await attached.end() });
    } else {
      getVoiceConnection(guild.id)?.destroy();
      await close();
    }
    await explainEnd(bot, guild.id, session, state);
  }
}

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
  const giveUp = createShutdownFailures();
  const close = async (): Promise<ShutdownResult> => {
    let outcome: StopOutcome;
    try {
      ifReadable(() => rememberAskers(session, state));
      state.stopAsked ||=
        ifReadable(() => recordingHadEnded(sessionDir, runId))?.unexplained === false;
      markEnded(session, state);
      await saveUnsavedClips(id, runId, sessionDir, { skip: busyClips });
      outcome = await closeRecoveredSession(bot, { ...session, status: "recording" });
    } catch (error) {
      if (!giveUp(error)) throw error;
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
function closeGuildLater(bot: Client, guildId: string): void {
  // Keeps what people asked for while the sessions couldn't be listed.
  const state = newRecoveryState(guildId);
  const finish = registerUnfinished(guildId, state, async () => {
    let left: RecoverableSession[];
    try {
      left = await listLeftSessions(guildId);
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

// The guild's open sessions from before this process started. One it started
// itself is live, or has a shutdown of its own. Told apart by their ids: the
// database's clock may differ from this one's.
async function listLeftSessions(guildId: string): Promise<RecoverableSession[]> {
  const sessions = await getRecoverableSessionsForGuild(guildId);
  const live = new Set(getActiveSessions().map(({ sessionId }) => sessionId));
  const channelId = lastShownIn(guildId);
  return sessions
    .filter(({ id }) => !wasStartedHere(id) && !live.has(id))
    .map((session) => (channelId ? { ...session, channelId } : session));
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

function logFailure(session: RecoverableSession, guildId: string, error: unknown) {
  console.error(
    `[recovery] could not recover session ${session.id} (run ${session.runId}, guild ${guildId}):`,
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
  let lastError = firstError;
  const recovered = await keepTrying(guild.id, retryDelaysMs, async () => {
    try {
      await recoverSession(bot, guild, session, state);
      console.log(`[recovery] recovered session ${session.id} on another try`);
      return true;
    } catch (error) {
      lastError = error;
      logFailure(session, guild.id, error);
      return false;
    }
  });
  if (recovered) return;

  try {
    // Nothing is wrong with the session itself while the database is away.
    if (isDatabaseUnreachable(lastError)) throw lastError;
    await failUnrecovered(session, lastError);
    await reportOutcome(bot, { runId: session.runId, sessionId: session.id }, "failed");
    noteClosed(guild.id, { sessionId: session.id, outcome: "failed" });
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
      removeStopNotes(session.sessionDir);
      await saveUnsavedClips(session.id, null, session.sessionDir);
      await removeSavedClips(session.id, session.sessionDir);
      forgetFailedStart(session.sessionDir);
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
      logFailure(session, guild.id, error);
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
  retryDelaysMs: readonly number[],
): Promise<void> {
  let retries: Promise<void>[] = [];
  const listed = await keepTrying(guild.id, retryDelaysMs, async () => {
    try {
      const sessions = await listLeftSessions(guild.id);
      retries = await recoverGuildSessions(bot, guild, sessions, retryDelaysMs);
      return true;
    } catch (error) {
      console.error(`[recovery] could not load sessions for guild ${guild.id}:`, error);
      return false;
    }
  });
  if (listed) await Promise.all(retries);
  else closeGuildLater(bot, guild.id);
}

// Never rejects, so one bad session or guild can't stop the bot from starting.
// Each session gets one attempt before this resolves; sessions that fail are
// retried in the background (see `retries`). A guild whose channels Discord
// can't tell yet is recovered once it can, however long that takes.
export async function recoverSessions(
  bot: Client,
  {
    retryDelaysMs = RETRY_DELAYS_MS,
    recordingsDir: root = recordingsDir(),
  }: RecoverSessionsOptions = {},
): Promise<RecoveryResult> {
  console.log("Recovering active sessions from Postgres.");
  const retries: Promise<void>[] = [clearDeletedSessions(root)];

  // Resolves to what is left to do for the guild; until that is done Libby may
  // still rejoin voice. Never rejects.
  const recoverGuild = async (guild: Guild): Promise<Promise<void>[]> => {
    const left: Promise<void>[] = [];
    const closed = await listClosedSessionDirs(guild.id, root);
    if (closed.length) left.push(clearClosedSessionClips(closed));
    let sessions: RecoverableSession[] | null = null;
    try {
      sessions = await listLeftSessions(guild.id);
    } catch (error) {
      console.error(`[recovery] could not load sessions for guild ${guild.id}:`, error);
    }
    const failed = sessions
      ? await recoverGuildSessions(bot, guild, sessions, retryDelaysMs)
      : [retryGuild(bot, guild, retryDelaysMs)];
    if (failed.length) {
      left.push(Promise.all(failed).then(() => endRecovery(guild.id)));
      firstTryDone(guild.id);
    } else endRecovery(guild.id);
    return left;
  };

  // Each guild has its turn once: after that, this process knows its sessions.
  const guilds = [...bot.guilds.cache.values()];
  const available = guilds.filter((guild) => guild.available);
  const recovered = new Set(available.map(({ id }) => id));
  const recoverLate = (guild: Guild) => {
    if (recovered.has(guild.id) || !guild.available) return;
    recovered.add(guild.id);
    console.log(`[recovery] guild ${guild.id} has become available`);
    beginRecovery(bot, [guild], Date.now());
    void recoverGuild(guild);
  };
  bot.on(Events.GuildAvailable, recoverLate);
  bot.on(Events.GuildCreate, recoverLate);

  // Commands already work, so a /stop from here on is remembered.
  // Also in a server that Discord can't tell about yet.
  beginRecovery(bot, guilds);
  for (const guild of available) retries.push(...(await recoverGuild(guild)));

  return { retries: Promise.all(retries).then(() => undefined) };
}
