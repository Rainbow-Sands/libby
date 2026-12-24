import { getVoiceConnection } from "@discordjs/voice";
import {
  Events,
  type Client,
  type Guild,
  type VoiceBasedChannel,
  type VoiceState,
} from "discord.js";
import { readdir } from "node:fs/promises";
import path from "node:path";
import {
  failProcessingRun,
  getClosedSessionDirs,
  getProcessingRun,
  getRecoverableSessionsForGuild,
  isRecordedElsewhere,
  recordRecordingHeartbeat,
  type RecoverableSession,
  storedErrorMessage,
} from "@rainbot/db";
import { beginSessionShutdown, finishSessionShutdown } from "@rainbot/worker";
import { attachRecordingSession } from "./session.ts";
import {
  addUnfinishedShutdown,
  type FinishShutdown,
  getActiveSession,
  getActiveSessions,
  getTakenOver,
  noteBeatHere,
  removeUnfinishedShutdown,
  type ShutdownResult,
  wasRecordedHere,
  wasReplaced,
  wasStartedHere,
} from "./recording.ts";
import { startsSettled } from "./start-attempt.ts";
import {
  beginRecovery,
  endRecovery,
  firstTryDone,
  keepTrying,
  lastShownIn,
  noteClosed,
  noteClosing,
  nothingToResume,
  rememberStops,
  requestsMade,
  tryRecoveryNow,
} from "./pending-recovery.ts";
import { postNotResumed, unsureMessage } from "./recovery-notice.ts";
import {
  finishRemovingClips,
  removeSavedClips,
  saveUnsavedClips,
  uploadsLeft,
} from "./clip-files.ts";
import { closeNeverStarted, forgetFailedStart, hasNoClips } from "./failed-start.ts";
import { warnAboutMissingFolders } from "./clip-folder.ts";
import { clearDeletedSessions } from "./deleted-sessions.ts";
import { createDatabaseFaults, createShutdownFailures } from "./shutdown-failures.ts";
import { removeRestartNote } from "./restart-note.ts";
import { noteRemovedClips } from "./removed-clips.ts";
import { readWaiting } from "./waiting-note.ts";
import { listEarlierPeople, listStrangersClips, TELL_UNSURE_AFTER_MS } from "./session-people.ts";
import { recordingsDirs } from "./recordings-dir.ts";
import { loadRecordingControl, recordingControlCheck } from "./commands/recording-control.ts";
import { noteUnusedClips, type ClosedSessionDir } from "./unused-clips.ts";
import {
  forgetStopAskers,
  markStopped,
  readStopAskers,
  readStopTime,
  recordingHadEnded,
  removeStopNotes,
} from "./stop-mark.ts";
import { readStopOutcome, type StopOutcome } from "./stop-outcome.ts";
import { showRecording } from "./recording-notice.ts";
import { outcomeAfterUploads, postStopped, reportOutcome } from "./stop-report.ts";
import { isRefusedByDiscord, postToChannel, postUntilSent } from "./post-retry.ts";
import { companyOf, humansIn } from "./session-company.ts";
import {
  DEFAULT_VOICE_CONNECTION_TIMINGS,
  STRANGERS_REASON,
  voiceLostNotice,
} from "./voice-connection.ts";

// A session whose recovery throws is retried in the background,
// so a database or storage outage at startup doesn't lose it and doesn't hold
// up the other sessions. Once every retry has failed its run is marked failed,
// so later startups don't hit the same error and crash-loop the bot for every
// guild. If the database is down for that, the session is closed later
// (closeLater). A guild whose sessions can't be listed is tried again on the
// same schedule.
// Close together, since nothing records meanwhile, and
// for about 13 minutes in all. Tries that fail because the database is away or has
// trouble of its own (createDatabaseFaults), or a note of a stop can't be read don't count: people may still be playing, so
// it is tried again until that is over, and MAX_AWAY_MS then decides whether the session goes on.
// /start, /stop and the Stop button bring the next try forward (tryRecoveryNow).
const RETRY_DELAYS_MS: readonly number[] = [5_000, ...Array.from({ length: 25 }, () => 30_000)];

// As long as a live session waits for its lost voice connection: people in the
// channel this long after the last sign of life are not taken for the same
// session.
const MAX_AWAY_MS = DEFAULT_VOICE_CONNECTION_TIMINGS.maxOutageMs;

export interface RecoverSessionsOptions {
  retryDelaysMs?: readonly number[];
  // Every place that sessions may be in.
  recordingsDir?: string | readonly string[];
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
  // Set once someone who may stop the session turned out to have asked for it.
  // Only they were answered, if at all, so everyone else is still to be told.
  askedFor: boolean;
  // Set while a /stop is about to tell everyone, or once people have been told.
  // Shared by the sessions of closeGuildLater, which one /stop answers for.
  told: { stop: boolean };
  // What became of the session once it was closed, and who else is told when
  // that changes (postStopped).
  outcome: StopOutcome | null;
  tell: (outcome: StopOutcome) => void;
  // Whether a note of a stop couldn't be read in the last attempt: it may have
  // been stopped before the restart.
  unsure: boolean;
  // Who may not according to the last read, but asked only after it began: they
  // may have been given a role before that.
  askedLate: Set<string>;
  // Set when Libby restarted before she recorded anyone: the channel /start was
  // run in.
  neverStartedIn?: string | null;
  // Who asked an earlier process for that, by session.
  askers: Map<string, string[]>;
  // The same about this process, also what came in since the last time.
  stopWasAsked: ReturnType<typeof rememberStops>;
}

function newRecoveryState(guildId: string): RecoveryState {
  return {
    endInsteadOfResume: false,
    stopAsked: false,
    askedFor: false,
    told: { stop: false },
    outcome: null,
    tell: () => {},
    unsure: false,
    askedLate: new Set(),
    askers: new Map(),
    stopWasAsked: rememberStops(guildId),
  };
}

async function checkStopAsked(session: RecoverableSession, state: RecoveryState): Promise<void> {
  if (state.askedFor) return;
  // One read for everyone, and one more if it came too early for someone: with a
  // slow database, someone who asks again and again would otherwise keep her out
  // of voice. Whoever the second came too early for as well is handed to the
  // session if that goes on.
  for (let reads = 0; reads < 2; reads++) {
    state.askedLate.clear();
    let before: number | null = null;
    const check = recordingControlCheck(session.campaignId, "stop");
    const mayStop = async (userId: string, nth = -1) => {
      before ??= requestsMade();
      const { allowed } = await check(userId);
      if (allowed) state.askedFor = state.stopAsked = true;
      else if (nth >= before) state.askedLate.add(userId);
      return allowed;
    };
    for (const userId of state.askers.get(session.id) ?? []) if (await mayStop(userId)) return;
    // Last, as it also hears of those who ask meanwhile.
    if (await state.stopWasAsked(session.id, mayStop)) state.stopAsked = true;
    if (state.stopAsked || state.askedLate.size === 0) return;
  }
}

// Another restart must not resume a session recovery has decided to end. When
// it stopped recording isn't known. Those who asked an earlier process may turn
// out to be why, which everyone else is still to be told.
function markEnded(session: RecoverableSession, state: RecoveryState): void {
  if (session.status === "closing") return;
  const askers = state.askers.get(session.id) ?? [];
  const unexplained = !state.stopAsked || state.askedFor || askers.length > 0;
  markStopped(session.sessionDir, null, { unexplained });
}

// A note on disk that says whether the recording had ended can't be read now.
class UnreadableNoteError extends Error {}

// Reads a note of a stop. Throws when the disk fails to say, which may pass:
// Libby must not join voice until then.
function readStrictly<T>(state: RecoveryState, read: () => T): T {
  try {
    return read();
  } catch (error) {
    state.unsure = true;
    throw new UnreadableNoteError("can't read a note of a stop", { cause: error });
  }
}

// Closing a session doesn't wait for what a note on disk says.
function ifReadable<T>(state: RecoveryState, read: () => T): T | null {
  try {
    return readStrictly(state, read);
  } catch (error) {
    console.error("[recovery] could not read a note of a stop:", error);
    return null;
  }
}

// Whether the recording had ended before, and if people know why.
function readEnd({ sessionDir, runId }: RecoverableSession, state: RecoveryState): boolean {
  const ended = recordingHadEnded(sessionDir, runId);
  if (ended && !ended.unexplained) state.stopAsked = state.told.stop = true;
  return ended !== null;
}

// Read before the session is closed, which deletes the note of them.
function rememberAskers({ id, sessionDir }: RecoverableSession, state: RecoveryState): void {
  if (!state.askers.has(id)) state.askers.set(id, readStopAskers(sessionDir));
}

// Says that the recording stopped when someone asked for that, and otherwise
// that the restart ended it. Never rejects.
async function explainEnd(
  bot: Client,
  guildId: string,
  session: RecoverableSession,
  state: RecoveryState,
): Promise<void> {
  // A /start took over from it. When that one recorded, people know; when it
  // failed, nothing records.
  if (getTakenOver(session.id)) {
    await startsSettled(guildId);
    if (wasReplaced(session.id)) return;
  }
  // Nothing is left to say, so nobody waits for the database.
  if (state.told.stop && state.stopAsked) return;
  try {
    await checkStopAsked(session, state);
  } catch (error) {
    console.error(`[recovery] could not check who stopped session ${session.id}:`, error);
  }
  if (state.askedFor && !state.told.stop) {
    // Discord may take a while, which recovery doesn't wait for.
    const findChannelId = async () =>
      (await getProcessingRun(session.runId))?.notificationChannelId ?? null;
    const { outcome } = state;
    state.tell = postStopped(bot, guildId, session.id, findChannelId, { outcome }).tell;
  }
  if (!state.stopAsked)
    await postNotResumed(bot, guildId, session, state.unsure, state.neverStartedIn);
}

// Sessions whose clips were set aside because they may be a stranger's. Closing
// such a session may take more than one try, and only the first moves them.
const doubtful = new Set<string>();

// Ends the edits of a waiting session's notice (showWaiting), by session.
// Resolves once none is under way.
const waitingNotices = new Map<string, () => Promise<unknown>>();

// The notice says that nothing is recorded while recovery can't rejoin yet, as
// it does while a live session is out of voice.
function showWaiting(bot: Client, { id, runId }: RecoverableSession): void {
  let wanted = true;
  let edit: Promise<unknown> = Promise.resolve();
  waitingNotices.set(id, () => {
    wanted = false;
    return edit.catch(() => undefined);
  });
  void postUntilSent(
    `that ${id} is not recording`,
    () => (edit = showRecording(bot, runId, false, () => wanted)),
    { wanted: () => wanted, hopeless: isRefusedByDiscord },
  );
}

// Whoever edits the notice next waits for this, so that theirs is the last word.
const noticeUpdated = async (sessionId: string) => waitingNotices.get(sessionId)?.();

// Null for a session in which nobody was recorded: that one is gone.
async function closeRecoveredSession(
  bot: Client,
  guildId: string,
  session: RecoverableSession,
  state: RecoveryState,
): Promise<StopOutcome | null> {
  const { id: sessionId, runId, status, sessionDir } = session;
  const ended = ifReadable(state, () => recordingHadEnded(sessionDir, runId));
  // On its own: also when /start failed, or the note of that can't be read.
  const stoppedAt = readStopTime(sessionDir) ?? undefined;
  // First, so another restart while the clips upload doesn't resume it.
  if (status === "recording") await beginSessionShutdown(sessionId, runId);
  if (ended?.startFailed && hasNoClips(sessionDir)) {
    // Read now, for explainEnd.
    state.neverStartedIn ??= (await getProcessingRun(runId))?.notificationChannelId ?? null;
    await closeNeverStarted({ guildId, sessionId, runId, sessionDir }, stoppedAt ?? null);
    removeStopNotes(sessionDir);
    forgetFailedStart(sessionDir);
    return null;
  }
  if (await finishRemovingClips(sessionId, sessionDir)) doubtful.add(sessionId);
  // A clip that storage refuses keeps its file and doesn't stop the session's
  // recovery. It rejects when the database can't be told about every clip: the
  // session must not close without them.
  await saveUnsavedClips(sessionId, runId, sessionDir);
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
  if (ended?.startFailed) forgetFailedStart(sessionDir);
  // Nothing has recorded since the crash. When it stopped is known only if
  // someone stopped it before. One that never began has no length to tell.
  const lastedUntil = ended?.recordedUntil ?? stoppedAt;
  const durationMs =
    lastedUntil && !ended?.startFailed
      ? lastedUntil.getTime() - session.startedAt.getTime()
      : undefined;
  const left = uploadsLeft(sessionId);
  const heard = { restarted: true, doubtful: doubtful.delete(sessionId) };
  const outcome = await readStopOutcome(sessionId, sessionDir, heard);
  await noticeUpdated(sessionId);
  await reportOutcome(bot, { runId, sessionId }, outcome, { durationMs });
  state.outcome = outcome;
  void outcomeAfterUploads(left, sessionId, sessionDir, heard).then(async (final) => {
    if (!final) return;
    state.outcome = final;
    state.tell(final);
    await reportOutcome(bot, { runId, sessionId }, final, { durationMs });
  });
  return outcome;
}

// Only people nobody knows are in the channel, but a clip on disk doesn't say
// yet whose it is, so they may be the session's.
class UnsurePeopleError extends Error {}

// The same because the note of strangers' clips can't be read, which may pass.
class UnreadableStrangersError extends UnsurePeopleError {}

// Whether a /start takes over from the session isn't known yet.
class TakeoverError extends Error {}

// None is the session's own trouble, so such a try doesn't count: MAX_AWAY_MS
// ends the session if it goes on.
function mayPass(error: unknown): boolean {
  return (
    error instanceof UnreadableNoteError ||
    error instanceof UnreadableStrangersError ||
    error instanceof TakeoverError
  );
}

// Tells whoever waits there that nobody is recorded meanwhile. The next return
// answers it, whatever was said after an earlier restart. Resolves to what takes
// it back. Never rejects.
async function sayUnsure(
  bot: Client,
  session: RecoverableSession,
  waiting: () => boolean,
): Promise<(() => Promise<unknown>) | null> {
  removeRestartNote(session.sessionDir);
  let posted: (() => Promise<unknown>) | null = null;
  await postUntilSent(
    `that it isn't known who is there — ${session.id}`,
    async () => {
      const run = await getProcessingRun(session.runId);
      const channelId = run?.notificationChannelId ?? null;
      const takeBack = await postToChannel(bot, channelId, unsureMessage(session.campaignName));
      // Posted so slowly that this is settled, and what came of it was said.
      if (!waiting()) await takeBack?.();
      else posted = takeBack ?? null;
    },
    { wanted: waiting, hopeless: isRefusedByDiscord },
  );
  return posted;
}

// Says why a session ended when only people from outside it were in the channel.
async function explainStrangers(bot: Client, session: RecoverableSession): Promise<void> {
  await postUntilSent(
    `the end of ${session.id}`,
    async () => {
      const run = await getProcessingRun(session.runId);
      const channelId = run?.notificationChannelId ?? null;
      await postToChannel(bot, channelId, voiceLostNotice(STRANGERS_REASON));
    },
    { hopeless: isRefusedByDiscord },
  );
}

async function recoverSession(
  bot: Client,
  guild: Guild,
  session: RecoverableSession,
  state: RecoveryState,
): Promise<void> {
  state.unsure = false;
  // On a retry she may have been moved since the session was listed.
  session.channelId = lastShownIn(guild.id) ?? session.channelId;
  const close = async () => {
    const closed = noteClosing(guild.id, session.id);
    try {
      ifReadable(state, () => rememberAskers(session, state));
      markEnded(session, state);
      const outcome = await closeRecoveredSession(bot, guild.id, session, state);
      if (outcome && noteClosed(guild.id, { sessionId: session.id, outcome }))
        state.told.stop = true;
    } finally {
      closed();
    }
  };

  // Taken over since it was listed: a new recording has begun.
  if (session.status === "closing" || getTakenOver(session.id) === "done") {
    console.log(`[recovery] completing shutdown for session ${session.id}`);
    await close();
    if (getTakenOver(session.id)) await explainEnd(bot, guild.id, session, state);
    return;
  }
  if (state.endInsteadOfResume) {
    console.log(`[recovery] ending session ${session.id} after it could not be resumed`);
    await close();
    await explainEnd(bot, guild.id, session, state);
    return;
  }
  // Never recorded again, whatever its row says.
  const hadEnded = () => readStrictly(state, () => readEnd(session, state));
  const closeEnded = async () => {
    console.log(`[recovery] the recording of session ${session.id} had ended, closing it`);
    await close();
    await explainEnd(bot, guild.id, session, state);
  };
  // While the disk can't say, she doesn't join, but the session may still end
  // for another reason below, six hours without a recording among them.
  let unreadable: unknown = null;
  let ended = false;
  try {
    ended = hadEnded();
    if (!ended) readStrictly(state, () => rememberAskers(session, state));
  } catch (error) {
    unreadable = error;
  }
  if (ended) {
    await closeEnded();
    return;
  }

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
    if (getTakenOver(session.id)) await explainEnd(bot, guild.id, session, state);
    return;
  }

  const [{ people, complete, note, noteError, lastClipAt }, control] = await Promise.all([
    listEarlierPeople(session.id, session.sessionDir),
    loadRecordingControl(session.campaignId).catch((error: unknown) => {
      console.error(`[recovery] could not read who may stop session ${session.id}:`, error);
      return null;
    }),
  ]);
  // When it last recorded. A beat from a bot that was away says since when, so
  // that restarts on the way back don't start the time again.
  const lastBeat = session.voiceLostAt ?? session.lastHeartbeatAt;
  const awaySince = new Date(
    Math.max(session.startedAt.getTime(), lastBeat?.getTime() ?? 0, lastClipAt),
  );
  if (Date.now() - awaySince.getTime() >= MAX_AWAY_MS) {
    console.log(`[recovery] ending session ${session.id}: it was away for too long`);
    await close();
    await explainEnd(bot, guild.id, session, state);
    return;
  }

  // The last things before rejoining: nothing may come between.
  if (!state.stopAsked) await checkStopAsked(session, state);
  if (state.stopAsked) {
    console.log(`[recovery] ending session ${session.id}, as someone asked for that`);
    await close();
    await explainEnd(bot, guild.id, session, state);
    return;
  }

  if (getTakenOver(session.id)) {
    // By the next try it is known whether that worked.
    throw new TakeoverError("a /start is taking over from this session");
  }
  if (unreadable) throw unreadable;

  const live = getActiveSession(guild.id);
  if (live) {
    console.log(`[recovery] ending session ${session.id}: ${live.sessionId} is being recorded`);
    if (live.sessionId !== session.id) await close();
    return;
  }

  // Whether someone removed the bot meanwhile isn't known, so only the session's
  // people are recorded again. In an empty channel, which gets the same grace
  // period as in a session that was never interrupted, the first to come is
  // checked. If she was waiting for them before the restart, she goes on with that,
  // whoever else is there.
  const waited = readWaiting(session.sessionDir);
  if (companyOf(humansIn(voiceChannel), people) === "strangers" && !(waited && complete)) {
    if (!complete) {
      // For the pages: nothing is recorded, and Libby is still at it.
      // Unless another process beats for it: then that one records it.
      if (
        wasRecordedHere(session.id) ||
        !(await isRecordedElsewhere(session.id, process.uptime()))
      ) {
        noteBeatHere(session.id);
        await recordRecordingHeartbeat(session.id, session.runId, { voiceLostAt: awaySince });
      }
      // The session's people may be on their way, so this has no end but the six hours.
      if (noteError) {
        throw new UnreadableStrangersError("can't read whose clips are a stranger's", {
          cause: noteError,
        });
      }
      throw new UnsurePeopleError("can't tell yet who was in the session");
    }
    console.log(`[recovery] ending session ${session.id}: only other people are there`);
    // As the last process would have, had it lived to see that.
    const strangersClips = note
      ? await listStrangersClips(session.id, session.sessionDir, note, people)
      : [];
    if (strangersClips.length > 0) noteRemovedClips(session.sessionDir, strangersClips, people);
    await close();
    void explainStrangers(bot, session);
    return;
  }

  // Once more, as a lot can happen while the database answers.
  if (hadEnded()) {
    await closeEnded();
    return;
  }

  // The session saves the clips the last process left once it is back in voice.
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
      {
        people,
        peopleComplete: complete,
        awaySince,
        lastClipAt,
        waited,
        campaignName: session.campaignName,
        noticeUpdated: noticeUpdated(session.id),
      },
      session.startedAt,
      control,
    );
    forgetStopAskers(session.sessionDir);
    const attached = getActiveSession(guild.id);
    for (const userId of state.askedLate) attached?.control.ask(userId);
  } catch (error) {
    console.error(`[recovery] could not resume session ${session.id}, ending it:`, error);
    state.endInsteadOfResume = true;
    // A session that got as far as registering itself owns its shutdown.
    const attached = getActiveSession(guild.id);
    if (attached) {
      const outcome = await attached.end();
      state.outcome = outcome;
      if (noteClosed(guild.id, { sessionId: session.id, outcome })) state.told.stop = true;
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
  const { id, runId } = session;
  const giveUp = createShutdownFailures();
  const close = async (): Promise<ShutdownResult> => {
    let outcome: StopOutcome | null;
    state.unsure = false;
    try {
      ifReadable(state, () => rememberAskers(session, state));
      ifReadable(state, () => readEnd(session, state));
      markEnded(session, state);
      outcome = await closeRecoveredSession(
        bot,
        guildId,
        { ...session, status: "recording" },
        state,
      );
    } catch (error) {
      if (!giveUp(error)) throw error;
      await failUnrecovered(session, error);
      await noticeUpdated(id);
      await reportOutcome(bot, { runId, sessionId: id }, "failed");
      state.outcome = outcome = "failed";
    }
    await explainEnd(bot, guildId, session, state);
    return outcome ? { outcome, sessionId: id } : { outcome: "nothing-open" };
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
    // Whoever asks tells everyone if it goes well.
    if (stopAsked) state.stopAsked = state.told.stop = true;
    return (closing ??= close()
      .then(
        (result) => {
          if (result.outcome === "unlisted") state.told.stop = false;
          else removeUnfinishedShutdown(guildId, finish);
          return result;
        },
        (error: unknown) => {
          state.told.stop = false;
          throw error;
        },
      )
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
    `Session could not be recovered after a restart: ${storedErrorMessage(error)}`,
  );
  console.error(
    `[recovery] gave up on session ${session.id} (run ${session.runId}) and marked it failed; ` +
      `any clips not yet uploaded remain in ${session.sessionDir}`,
  );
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
  let failed = false;
  let waiting = true;
  const isDatabasesFault = createDatabaseFaults();
  let toldUnsure: Promise<(() => Promise<unknown>) | null> | null = null;
  const stillWaiting = () => waiting && !getTakenOver(session.id);
  const unsureSince = Date.now();
  const unsure = () => lastError instanceof UnsurePeopleError;
  // Whoever comes now may be from the session, and is then recorded at once.
  const onVoiceState = (_old: VoiceState, { guild: { id }, channelId }: VoiceState) => {
    if (id === guild.id && channelId === session.channelId && unsure()) void tryRecoveryNow(id);
  };
  bot.on(Events.VoiceStateUpdate, onVoiceState);
  if (session.status === "recording") showWaiting(bot, session);
  const attempt = async () => {
    try {
      await recoverSession(bot, guild, session, state);
      console.log(`[recovery] recovered session ${session.id} on another try`);
      return true;
    } catch (error) {
      lastError = error;
      logFailure(session, guild.id, error);
      if (unsure() && !toldUnsure && Date.now() - unsureSince >= TELL_UNSURE_AFTER_MS) {
        toldUnsure = sayUnsure(bot, session, stillWaiting);
      }
      return isDatabasesFault(error) || mayPass(error) ? "not-counted" : false;
    }
  };
  const giveUp = async () => {
    try {
      if (lastError instanceof UnsurePeopleError) {
        // Nothing else is wrong with it, so it is closed with what it has.
        state.endInsteadOfResume = true;
        await recoverSession(bot, guild, session, state);
        return;
      }
      // Nothing is wrong with the session itself then.
      if (isDatabasesFault(lastError)) throw lastError;
      await failUnrecovered(session, lastError);
      failed = true;
      if (noteClosed(guild.id, { sessionId: session.id, outcome: "failed" })) {
        state.told.stop = true;
      }
    } catch (error) {
      console.error(
        `[recovery] could not recover session ${session.id} (run ${session.runId}), closing it later:`,
        error,
      );
      closeLater(bot, guild.id, session, state);
    }
  };
  await keepTrying(guild.id, retryDelaysMs, attempt, giveUp).finally(() => {
    waiting = false;
    void noticeUpdated(session.id);
    bot.off(Events.VoiceStateUpdate, onVoiceState);
    // The new recording has a notice of its own, and "nothing is being recorded"
    // would be untrue beside it.
    if (getTakenOver(session.id)) {
      void toldUnsure
        ?.then((takeBack) => takeBack?.())
        .catch((error: unknown) =>
          console.error(`[recovery] could not take back a message of ${session.id}:`, error),
        );
    }
  });
  if (!failed) return;
  state.outcome = "failed";
  await noticeUpdated(session.id);
  await reportOutcome(bot, { runId: session.runId, sessionId: session.id }, "failed");
  await explainEnd(bot, guild.id, session, state);
}

// Clips left on disk for the guild's sessions that closed while the bot was
// away (stopped from the failures page, or given up on by recovery). Listed
// before the guild's own sessions are recovered, so a session recovery closes
// meanwhile is left to recovery. Only sessions whose row says they no longer
// record are listed.
async function listClosedSessionDirs(
  guildId: string,
  roots: readonly string[],
): Promise<ClosedSessionDir[]> {
  try {
    const names = await Promise.all(
      roots.map((root) => readdir(path.join(root, guildId)).catch(() => [])),
    );
    return await getClosedSessionDirs(guildId, [...new Set(names.flat())]);
  } catch (error) {
    console.error(`[recovery] could not list clips of closed sessions in ${guildId}:`, error);
    return [];
  }
}

// Each leftover clip is saved if its session can still use it, and otherwise
// deleted with its upload; the session's directory goes once it is empty.
// Never rejects.
async function clearClosedSessionClips(sessions: readonly ClosedSessionDir[]): Promise<void> {
  await noteUnusedClips(sessions);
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
  warnAboutMissingFolders(sessions.map(({ sessionDir }) => sessionDir));
  const recover = async (session: RecoverableSession) => {
    const state = newRecoveryState(guild.id);
    try {
      await recoverSession(bot, guild, session, state);
    } catch (error) {
      logFailure(session, guild.id, error);
      retries.push(retrySession(bot, guild, session, state, error, retryDelaysMs));
    }
  };
  // Those Libby may have to get back into voice for come first: closing the
  // others can take minutes.
  for (const session of sessions) if (session.status === "recording") await recover(session);
  if (!retries.length) nothingToResume(guild.id);
  for (const session of sessions) if (session.status !== "recording") await recover(session);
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
  const isDatabasesFault = createDatabaseFaults();
  const attempt = async () => {
    try {
      const sessions = await listLeftSessions(guild.id);
      retries = await recoverGuildSessions(bot, guild, sessions, retryDelaysMs);
      return true;
    } catch (error) {
      console.error(`[recovery] could not load sessions for guild ${guild.id}:`, error);
      return isDatabasesFault(error) ? "not-counted" : false;
    }
  };
  await keepTrying(guild.id, retryDelaysMs, attempt, () => closeGuildLater(bot, guild.id));
  await Promise.all(retries);
}

// Never rejects, so one bad session or guild can't stop the bot from starting.
// Each session gets one attempt before this resolves; sessions that fail are
// retried in the background (see `retries`). A guild whose channels Discord
// can't tell yet is recovered once it can, however long that takes.
export async function recoverSessions(
  bot: Client,
  {
    retryDelaysMs = RETRY_DELAYS_MS,
    recordingsDir: recordings = recordingsDirs(),
  }: RecoverSessionsOptions = {},
): Promise<RecoveryResult> {
  console.log("Recovering active sessions from Postgres.");
  const roots = [recordings].flat();
  const retries: Promise<void>[] = roots.map(clearDeletedSessions);

  // Resolves to what is left to do for the guild; until that is done Libby may
  // still rejoin voice. Never rejects.
  const recoverGuild = async (guild: Guild): Promise<Promise<void>[]> => {
    const left: Promise<void>[] = [];
    const closed = await listClosedSessionDirs(guild.id, roots);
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
  // All at once, so one guild's uploads don't keep the bot out of another's voice.
  for (const left of await Promise.all(available.map(recoverGuild))) retries.push(...left);

  return { retries: Promise.all(retries).then(() => undefined) };
}
