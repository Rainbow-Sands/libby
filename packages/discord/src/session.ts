import {
  escapeMarkdown,
  PermissionFlagsBits,
  type Client,
  type VoiceBasedChannel,
} from "discord.js";
import { type AudioReceiveStream, EndBehaviorType, VoiceConnectionStatus } from "@discordjs/voice";
import {
  errorForLog,
  failProcessingRun,
  getProcessingRun,
  isDatabaseUnreachable,
  isRecordingOpen,
  recordRecordingHeartbeat,
  saveRecordingChannel,
  storedErrorMessage,
} from "@rainbot/db";
import prism from "prism-media";
import path from "path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { isSilent, untilAnswering } from "./disk.ts";
import {
  addUnfinishedShutdown,
  type CarriedOn,
  setActiveSession,
  removeUnfinishedShutdown,
  type FinishShutdown,
  type RecordingSession,
  trackEnding,
} from "./recording.ts";
import { createSessionEnder, SessionShutdownIncompleteError } from "./session-end.ts";
import {
  closeNeverStarted,
  forgetFailedStart,
  forgetStartUnderway,
  noteFailedStart,
} from "./failed-start.ts";
import type { StartEnd } from "./start-attempt.ts";
import { createShutdownFailures } from "./shutdown-failures.ts";
import { closeRecordingNotice, showRecording } from "./recording-notice.ts";
import {
  EMPTY_CLIP_REASON,
  readStopOutcome,
  SAVING_NOTE,
  type StopOutcome,
} from "./stop-outcome.ts";
import { keepStopAskers, markStopped, noteAsker, removeStopNotes } from "./stop-mark.ts";
import { outcomeAfterUploads, postStopped, reportOutcome } from "./stop-report.ts";
import {
  CONTROL_WAIT_MS,
  type RecordingControlRecord,
  rememberRecordingControl,
} from "./commands/recording-control.ts";
import { startRecordingHeartbeat } from "./recording-heartbeat.ts";
import { ClipRestarts } from "./clip-restarts.ts";
import { endStarts } from "./start-attempt.ts";
import { momentAgo, msSince, type Moment } from "./time-passed.ts";
import { watchForAudio } from "./audio-watch.ts";
import { createStreamErrorLog } from "./stream-error-log.ts";
import { finishActiveActivations, type FinalizableActivation } from "./session-shutdown.ts";
import { CHANNELS, SAMPLE_RATE, spawnClipEncoder, type ClipEncoder } from "./clip-encoder.ts";
import { OpusGapFiller } from "./gap-filler.ts";
import {
  DENIED_REASON,
  joinRecordingVoiceChannel,
  NEW_GATEWAY_SESSION_LEAD_MS,
  NO_ANSWER_REASON,
  REMOVED_REASON,
  NOT_RESUMED_REASON,
  STRANGERS_REASON,
  superviseVoiceConnection,
  voiceLostNotice,
  type RecordingVoiceConnection,
} from "./voice-connection.ts";
import { describeDuration, watchVoiceChannel } from "./voice-channel-watch.ts";
import { EMPTY_CHANNEL_GRACE_MS } from "./env.ts";
import { gatewaySessionId, isGatewayUp, watchGatewaySessions } from "./gateway.ts";
import { forgetRemovedClips, noteRemovedClips } from "./removed-clips.ts";
import { isRefusedByDiscord, postToChannel, postUntilSent } from "./post-retry.ts";
import { notResumedMessage, unsureMessage } from "./recovery-notice.ts";
import { openRestartNote } from "./restart-note.ts";
import {
  ASK_AGAIN_MS,
  listEarlierPeople,
  LOOKS_BEFORE_TELLING,
  MAX_ASKS,
} from "./session-people.ts";
import { trackStrangerClips } from "./stranger-clips.ts";
import { forgetWaiting, noteWaiting, type Waiting } from "./waiting-note.ts";
import { within } from "./within.ts";
import { trackUnseenClips } from "./unseen-clips.ts";
import { humansIn, trackSessionCompany } from "./session-company.ts";
import {
  busyClips,
  checkClipAudio,
  removeClip,
  removeSavedClips,
  removeSidecar,
  removeStrangersClips,
  saveClip,
  saveUnsavedClips,
  trackUpload,
  uploadsLeft,
  writeSidecar,
} from "./clip-files.ts";
import { makeClipFile, makeClipFolder } from "./clip-folder.ts";
import { registerClip, type Registration } from "./clip-registration.ts";
import {
  beginSessionShutdown,
  discardAudioSegment,
  finishSessionShutdown,
  registerAudioSegment,
  type SegmentRef,
} from "@rainbot/worker";

const FRAME_SIZE = 960; // 20ms at 48kHz — Discord's standard Opus frame duration
// A clip ends after this long without packets from its speaker.
const CLIP_END_SILENCE_MS = 2000;
// How much later than their leaving what someone said may still arrive.
const LATE_PACKETS_MS = 5_000;
// How long someone counts as back after they were heard, while Discord doesn't
// show them in the channel.
const HEARD_FOR_MS = 60_000;
// How long a /start for the campaign she waits for may take until she records
// again, and until Discord shows the person who used it in a voice channel.
const CARRY_ON_MS = 60_000;
const UNSEEN_FOR_MS = 5_000;
const LOOK_MS = 250;
// How long her voice connection may take to change with the channel.
const CHANGE_VOICE_MS = 60_000;
// If it changed this shortly before Discord said that she moved, that was for the
// new channel: the two come from Discord separately.
const CHANGED_JUST_BEFORE_MS = 1_000;
// How long Discord may take to move her to another channel.
const MOVE_MS = 10_000;
// Someone who never stops for that long gets a new clip at their first short
// pause after SPLIT_AT_PAUSE_MS, or mid-word at SPLIT_ANYWAY_MS. It bounds what
// one bad clip can lose, and lets long speeches be transcribed as they go.
export const SPLIT_AT_PAUSE_MS = 5 * 60_000;
export const SPLIT_ANYWAY_MS = 10 * 60_000;
// When the new clip's encoder can't start, the old clip goes on this long
// before another try.
export const SPLIT_RETRY_MS = 30_000;
// A clip refused within this long of its start began after its session was closed.
// Shorter than the wait before a second attempt (REGISTRATION_RETRY_DELAYS_MS).
const REFUSED_AT_ONCE_MS = 1_000;
// For a clip that the disk can't read, though it answers.
const UNREAD_RETRY_MS = 60_000;
// Between tries at listing the clips a restart left unsaved.
const EARLIER_CLIPS_RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000];
// One 20ms frame of silence, substituted for a packet the decoder couldn't
// parse so a single bad packet doesn't leave an audible gap or resync issue.
const SILENT_FRAME = Buffer.alloc(FRAME_SIZE * CHANNELS * 2);
interface ActiveActivation extends Required<FinalizableActivation> {
  // Settles once the clip stops receiving audio, before it is finalized.
  listening: Promise<void>;
  completed: Promise<void>;
  // When a pause is a good place to split it.
  splitAtMs: number;
  // Whether it can still be handed over: false once the clip is ending.
  receiving: () => boolean;
  // Ends the clip but keeps its receive stream open, for the speaker's next
  // clip to take over.
  handOver: () => AudioReceiveStream;
}

function subscribe(connection: RecordingVoiceConnection, userId: string): AudioReceiveStream {
  return connection.receiver.subscribe(userId, {
    end: { behavior: EndBehaviorType.AfterSilence, duration: CLIP_END_SILENCE_MS },
  });
}

function startActivation(
  sessionDir: string,
  ref: SegmentRef,
  ffmpegProcess: ClipEncoder,
  // Receives the speaker's audio, and subscribes again after a stream error,
  // unless nobody may be recorded now.
  firstStream: AudioReceiveStream,
  resubscribe: () => AudioReceiveStream | null,
  onStreamError: (error: Error) => void,
  // Readable is false when the disk can't say now what the clip holds.
  onDone: (endedAt: string, readable: boolean) => Promise<void>,
  onDiscard: (reason: string) => Promise<void>,
  // Called once the clip is encoded, or before it stops listening: as soon as
  // its encoder fails, or once none of the speaker's packets could be read for
  // as long as a silence that ends a clip.
  onOutcome: (outcome: "encoded" | "encoder failed" | "unreadable") => void,
  // Called for each packet of the speaker's audio.
  onAudio: () => void,
): ActiveActivation {
  const outputPath = path.join(sessionDir, ref.audioFile);

  // The receiver drops this user's subscription when the stream closes, so a
  // new activation can subscribe from then on.
  let resolveListening!: () => void;
  const listening = new Promise<void>((resolve) => (resolveListening = resolve));
  // Keeps the clip in step with the real clock across short pauses, so
  // Whisper's in-clip timestamps place each utterance correctly.
  const gapFiller = new OpusGapFiller();

  let finishing = false;
  // When the speaker's audio stopped, kept so a lost clip's length is known.
  let endedAt: string | undefined;
  const markEnded = (trailingSilenceMs = 0) => {
    endedAt ??= new Date(Date.now() - trailingSilenceMs).toISOString();
  };
  let stdinEnded = false;
  let resolveCompleted: () => void;
  const completed = new Promise<void>((resolve) => {
    resolveCompleted = resolve;
  });

  const endFfmpegInput = () => {
    if (stdinEnded) return;
    stdinEnded = true;
    ffmpegProcess.stdin?.end();
  };

  // A malformed Opus packet (packet loss, jitter, etc.) is a normal occurrence
  // on a live voice connection. Once a Decoder's _transform callback fires
  // with an error, Node permanently destroys that stream — it can't process
  // any further chunks — so we swap in a fresh decoder and keep going rather
  // than ending the whole activation over one bad packet.
  let opusDecoder: InstanceType<typeof prism.opus.Decoder>;

  const wireDecoder = () => {
    opusDecoder = new prism.opus.Decoder({
      rate: SAMPLE_RATE,
      channels: CHANNELS,
      frameSize: FRAME_SIZE,
    });
    opusDecoder.on("end", () => {
      if (finishing) endFfmpegInput();
    });
    opusDecoder.on("error", (err) => {
      console.error(`opus decode error (${ref.userId}), skipping packet:`, err);
      gapFiller.unpipe(opusDecoder as any);
      opusDecoder.unpipe(ffmpegProcess.stdin! as any);
      opusDecoder.destroy();
      if (finishing) {
        endFfmpegInput();
        return;
      }
      if (ffmpegProcess.stdin?.writable) {
        ffmpegProcess.stdin.write(SILENT_FRAME);
      }
      wireDecoder();
      gapFiller.pipe(opusDecoder as any);
    });
    // Ending ffmpeg's stdin is handled separately (below), since decoders get
    // swapped out mid-activation and shouldn't each end the shared stdin.
    opusDecoder.pipe(ffmpegProcess.stdin! as any, { end: false });
  };
  wireDecoder();

  // Stop accepting packets, drain anything already received, and let the
  // decoder flush before closing ffmpeg's stdin.
  const endClip = () => {
    finishing = true;
    clearTimeout(noPacketTimer);
    markEnded();
    audioStream.pause();
    audioStream.unpipe(gapFiller);
    gapFiller.stopFilling();

    let packet: Buffer | null;
    while ((packet = audioStream.read() as Buffer | null) !== null) {
      gapFiller.write(packet);
    }

    if (opusDecoder.destroyed) {
      endFfmpegInput();
    } else {
      // Ends the decoder through the pipe once queued packets are through.
      gapFiller.end();
    }
  };

  // Also used at session shutdown, when AfterSilence has not had a chance to
  // end the stream.
  const finish = (): Promise<void> => {
    if (!finishing) {
      endClip();
      audioStream.destroy();
    }
    return completed;
  };

  const receiving = () => !finishing && !audioStream.destroyed && !audioStream.readableEnded;
  // Synchronous, so no packet arrives between this clip and the next.
  const handOver = (): AudioReceiveStream => {
    audioStream.off("error", onError);
    audioStream.off("end", onEnd);
    audioStream.off("close", onClose);
    audioStream.off("data", onPacket);
    endClip();
    resolveListening();
    return audioStream;
  };

  // The receiver destroys the stream over a single packet it can't decrypt.
  // The encoder is fine, so the clip goes on with a new stream.
  let streamFailed = false;
  const onError = (err: Error) => {
    streamFailed = true;
    // A destroyed stream stays piped otherwise, one more for every bad packet.
    audioStream.unpipe(gapFiller);
    onStreamError(err);
  };
  const onEnd = () => {
    finishing = true;
    clearTimeout(noPacketTimer);
    // The stream ends only after the silence that closes a clip.
    markEnded(CLIP_END_SILENCE_MS);
  };
  const onClose = () => {
    const next = streamFailed && !finishing ? resubscribe() : null;
    if (next) {
      listenTo(next);
      return;
    }
    if (!finishing) void finish();
    resolveListening();
  };

  // A stream times the silence that ends a clip only from its first packet, so
  // until then the clip does, from the last packet of the stream before.
  let lastPacketAt = performance.now();
  let noPacketTimer: ReturnType<typeof setTimeout> | undefined;
  const onPacket = () => {
    onAudio();
    lastPacketAt = performance.now();
    clearTimeout(noPacketTimer);
  };
  let audioStream!: AudioReceiveStream;
  const listenTo = (stream: AudioReceiveStream) => {
    audioStream = stream;
    streamFailed = false;
    clearTimeout(noPacketTimer);
    noPacketTimer = setTimeout(
      () => {
        markEnded(CLIP_END_SILENCE_MS);
        onOutcome("unreadable");
        void finish();
      },
      Math.max(0, lastPacketAt + CLIP_END_SILENCE_MS - performance.now()),
    );
    stream.on("error", onError);
    stream.on("end", onEnd);
    stream.on("close", onClose);
    stream.pipe(gapFiller);
    stream.on("data", onPacket);
  };
  listenTo(firstStream);
  gapFiller.pipe(opusDecoder! as any);

  // Used only when finalizing has overrun its deadline. What ffmpeg wrote
  // before it was killed is still saved below.
  const abort = () => {
    if (ffmpegProcess.exitCode === null && ffmpegProcess.signalCode === null) {
      ffmpegProcess.kill("SIGKILL");
    }
  };

  ffmpegProcess.on("close", async (code, signal) => {
    // An encoder that failed, or quit while its speaker was still talking,
    // records nothing more. ffmpeg writes a clip out as it goes, so what came
    // before is as good as any other clip.
    if (code !== 0 || !stdinEnded) {
      onOutcome("encoder failed");
      console.error(`[session] encoder of segment ${ref.segmentId} failed (${signal ?? code})`);
      void finish();
      opusDecoder.destroy();
    } else {
      onOutcome("encoded");
    }
    try {
      const audio = checkClipAudio(outputPath);
      // Missing: it was written to a disk that isn't there any more, or is
      // hidden by another. It may turn up.
      if (audio !== "empty") {
        markEnded();
        await onDone(endedAt!, audio === "usable");
      } else {
        await onDiscard(
          code === 0
            ? EMPTY_CLIP_REASON
            : signal
              ? `ffmpeg was killed by ${signal}`
              : `ffmpeg exited with ${code}`,
        );
      }
    } catch (error) {
      console.error(`[session] could not finalize segment ${ref.segmentId}:`, error);
    } finally {
      resolveCompleted();
    }
  });

  return {
    listening,
    completed,
    finish,
    abort,
    splitAtMs: Date.now() + SPLIT_AT_PAUSE_MS,
    receiving,
    handOver,
  };
}

export interface ResumedSession {
  // The session's people, as far as they are known.
  people: Iterable<string>;
  // False when someone may be missing from them.
  peopleComplete: boolean;
  // The last process's last sign of life.
  awaySince: Date;
  // When its last clip ended, in ms since 1970, as far as that is known.
  lastClipAt?: number;
  // Everyone had left before the restart.
  waited?: Waiting | null;
  campaignName: string;
  // Settles once recovery no longer edits the notice.
  noticeUpdated?: Promise<unknown>;
}

export function attachRecordingSession(
  client: Client,
  voiceChannel: VoiceBasedChannel,
  guildId: string,
  channelId: string,
  sessionId: string,
  runId: string,
  sessionDir: string,
  campaignId: string,
  // Rejoining after a restart. It records only once one of the session's people
  // is there, and clips the last process left are saved in the background, so
  // nobody waits for storage to be recorded again.
  resumed: ResumedSession | null = null,
  startedAt = new Date(),
  // Who may stop this recording, as read before it began.
  control: RecordingControlRecord | null = null,
  // Who ran /start, to be told what no channel takes.
  startedBy: string | null = null,
): void {
  makeClipFolder(sessionDir, resumed !== null);

  const connection = joinRecordingVoiceChannel(
    {
      channelId,
      guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator as any,
      selfDeaf: false,
    },
    sessionId,
    () => gatewaySessionId(client.guilds.cache.get(guildId)),
  );

  // Why it ended before Libby was in voice, if it does.
  let whyNeverJoined: StartEnd = "stopped";
  let markJoined!: (never: StartEnd | null) => void;
  const joined = new Promise<StartEnd | null>((resolve) => (markJoined = resolve));
  if (resumed) markJoined(null);

  // Before a restart, clips may have been lost that nobody knows of.
  let heardAll = !resumed;
  const restartNote = resumed && openRestartNote(sessionDir);
  const attachedAt = new Date();
  // Whether everyone from before a restart is known.
  let everyoneKnown = resumed?.peopleComplete ?? true;

  let segmentCounter = 0;
  // Every clip begun here. Added before the clip is registered, so any other
  // clip in Postgres is from before the restart.
  const startedHere = new Set<string>();
  // Activations still receiving audio, by user, and every activation that has
  // not finished uploading yet.
  const listening = new Map<string, ActiveActivation>();
  const activeActivations = new Set<ActiveActivation>();
  // Open receive streams of speakers whose clip failed, whose next packet
  // starts a new one.
  const awaitingPacket = new Map<string, AudioReceiveStream>();
  const uploads = new Set<Promise<unknown>>();
  const registrations = new Set<Promise<Registration>>();
  // Tells clips still waiting to be registered that recording has stopped.
  const recordingStopped = new AbortController();

  // The session was closed by something other than this process: the failures
  // page, or another bot.
  let closedElsewhere = false;
  // Clips begun after that, which nobody may keep. The clocks can't tell them
  // from clips begun before (registerLateSegments), but here it is known.
  const begunTooLate = new Set<string>();
  const isUnwanted = (segmentId: string) => removed.has(segmentId) || begunTooLate.has(segmentId);
  // Before any is deleted, so that a restart, or a disk that refuses, never makes
  // one the session's (finishRemovingClips).
  const noteUnwanted = () =>
    noteRemovedClips(sessionDir, [...removed, ...begunTooLate], company.people());

  // Clips of people who aren't part of the session, on their way out.
  const removed = new Set<string>();
  const whatWasHeard = () => ({
    heardAll,
    strangersHeard: removed.size > 0,
    restarted: resumed !== null,
  });
  const removeUnwanted = async (): Promise<boolean> => {
    const ids = [...removed, ...begunTooLate];
    // At once, so nothing uploads them later.
    await Promise.all(ids.map((id) => removeClip(sessionDir, id)));
    // A clip Postgres doesn't have yet can't be marked there.
    await Promise.allSettled(registrations);
    return removeStrangersClips(sessionId, sessionDir, ids);
  };

  const startRemoving = () => {
    meetMembers();
    if (!everyoneKnown) {
      console.error("[session] kept all clips: not sure who was there before the restart");
      return;
    }
    for (const id of unseen.ofStrangers()) removed.add(id);
    if (!removed.size) return;
    noteUnwanted();
    removeUnwanted().catch((err: unknown) =>
      console.error("[session] could not remove strangers' clips yet:", err),
    );
  };

  // When the last clip known of began, or for one from before a restart, when
  // it ended if that is known.
  let lastClipAt = resumed?.awaySince.getTime() ?? 0;
  if (resumed?.waited?.since && resumed.peopleComplete && resumed.lastClipAt !== undefined) {
    lastClipAt = Math.max(resumed.waited.since.getTime(), resumed.lastClipAt);
  }
  // Until when the session went on, for people: the last time it recorded, or
  // when everyone left, if that isn't now. `endsAt` is its end in Postgres and in
  // the note on disk (stop-mark.ts), which is never before one of its clips began.
  // After a restart there may be one from before that nobody here knows of, for
  // example on a disk that is missing now. It may have begun at any time until this
  // process took over.
  const wentOnUntil = () => {
    const lastRecorded = Math.min(
      Date.now(),
      voice.awaySince()?.getTime() ?? Infinity,
      // Unless someone is talking whom Discord doesn't show.
      listening.size ? Infinity : (channelWatch.emptySince ?? Infinity),
    );
    const until = Math.max(lastRecorded, lastClipAt + 1);
    return {
      until,
      endsAt: new Date(resumed ? Math.max(until, attachedAt.getTime()) : until),
    };
  };
  // Fixed once it is stopping.
  let stopped: ReturnType<typeof wentOnUntil> | null = null;
  const lastedMs = () =>
    Math.max(0, (stopped ?? wentOnUntil()).until - session.startedAt.getTime());

  let stopTold = false;
  // For an ending that everyone is told of in a message of its own.
  const endAndTell = (madeWay: string | null = null) => {
    // Leaves voice, and is noted on disk, before anyone is told.
    const ending = endSession();
    if (!session.inVoice) {
      // Nothing was recorded, which /start says.
      ending.catch((err: unknown) => console.error("[session] could not end:", err));
      return;
    }
    stopTold = true;
    const { tell } = postStopped(client, guildId, sessionId, findNotificationChannel, {
      durationMs: lastedMs(),
      madeWay,
    });
    ending.catch((err: unknown) => {
      console.error("[session] could not end:", err);
      tell("unclosed");
    });
    void closed.then(tell);
    void settled.then((later) => later && tell(later));
  };
  const remembered = rememberRecordingControl(campaignId, control, {
    note: (userId) => noteAsker(sessionDir, userId),
    keep: (userIds) => keepStopAskers(sessionDir, userIds),
    // Someone in the channel may be a member by now.
    onRead: () => {
      if (isWaiting()) channelWatch.checkNow();
    },
    stop: () => {
      console.log(`[session] stopping ${guildId}:${sessionId}, as someone asked before`);
      endAndTell();
    },
  });

  // Set once shutdown starts: no new activations from then on.
  let stopping = false;
  const stopListening = () => {
    stopping = true;
    stopped ??= wentOnUntil();
    recordingStopped.abort();
    channelWatch.stop();
    company.stop();
    voice.stop();
    audioWatch.stop();
    stopWatchingGateway();
    heartbeat.stop();
    restarts.stop();
    for (const stream of awaitingPacket.values()) stream.destroy();
    restartNote?.stop();
    clearTimeout(askTimer);
    clearTimeout(heardTimer);
    remembered.stop();
    connection.receiver.speaking.off("start", speakingStartHandler);
    // Nothing said from now on is recorded, however long the database takes
    // to close the session. What was already said is kept.
    for (const activation of activeActivations) void activation.finish();
  };
  let markLeftVoice!: () => void;
  const leftVoice = new Promise<void>((resolve) => (markLeftVoice = resolve));
  // The notice says whether anything is being recorded, and is edited when
  // recording stops and again when it is known what became of the session, one
  // edit at a time so the last word stays.
  let noticeUpdates: Promise<unknown> = resumed?.noticeUpdated ?? Promise.resolve();
  const updateNotice = (update: () => Promise<unknown>): Promise<unknown> => {
    const updated = noticeUpdates.then(update);
    noticeUpdates = updated.catch(() => undefined);
    return updated;
  };
  const reportStop = (outcome: StopOutcome) => {
    // Without a recording there was no notice.
    if (!session.inVoice) return;
    void updateNotice(() =>
      reportOutcome(client, { runId, sessionId }, outcome, { durationMs: lastedMs() }),
    );
  };
  let closedInDatabase = false;
  const ender = createSessionEnder({
    stopListening,
    waitForRegistrations: async () => {
      await Promise.allSettled(registrations);
    },
    beginShutdown: () => beginSessionShutdown(sessionId, runId),
    finishActivations: () => finishActiveActivations(activeActivations.values()),
    releaseVoice: () => {
      // The connection may already be gone (that is why some sessions end).
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      setActiveSession(guildId, null);
      // Until the session is closed, /stop and unsaved-clips.ts join (or retry)
      // this shutdown.
      addUnfinishedShutdown(guildId, finishEnding);
      // Recording has stopped, whatever happens to the rest of the shutdown.
      if (session.inVoice) {
        void updateNotice(() =>
          closeRecordingNotice(client, runId, SAVING_NOTE, { durationMs: lastedMs() }),
        );
      }
      markLeftVoice();
    },
    waitForUploads: async (saved) => {
      await Promise.allSettled([
        ...[...uploads].map((upload) => upload.then(saved)),
        savingEarlierClips,
      ]);
    },
    saveLeftoverClips: async (limit) => {
      const skip = new Set([...busyClips, ...removed, ...begunTooLate]);
      await saveUnsavedClips(sessionId, runId, sessionDir, { skip, limit });
    },
    finishShutdown: async () => {
      // Before the transcript is made, and again if it was done already: a
      // registration that was given up on may have reached Postgres since.
      if (removed.size + begunTooLate.size > 0 && (await removeUnwanted())) {
        forgetRemovedClips(sessionDir);
      }
      const { endsAt } = (stopped ??= wentOnUntil());
      if (session.inVoice) await finishSessionShutdown(sessionId, runId, endsAt);
      else await closeNeverStarted({ guildId, sessionId, runId, sessionDir }, endsAt);
      closedInDatabase = true;
      removeStopNotes(sessionDir);
      if (!session.inVoice) forgetFailedStart(sessionDir);
    },
    removeSavedClips: () => removeSavedClips(sessionId, sessionDir),
  });

  // Clips from before the restart. A clip that still can't be saved gets another
  // try when the session ends, as does all of this if the database keeps
  // failing.
  let savingEarlierClips: Promise<unknown> = Promise.resolve();
  const saveEarlierClips = (retry = 0) => {
    if (stopping) return;
    savingEarlierClips = saveUnsavedClips(sessionId, runId, sessionDir, {
      skip: startedHere,
    }).catch((error: unknown) => {
      console.error(`[session] could not save earlier clips of ${sessionId}:`, error);
      const delay = EARLIER_CLIPS_RETRY_DELAYS_MS[retry];
      if (delay !== undefined) setTimeout(() => saveEarlierClips(retry + 1), delay);
    });
  };

  // Clips that ended while the disk couldn't say what they hold, or give it. Saved as soon as
  // it can, or when the session ends.
  const unread = new Set<string>();
  const saveLater = (segmentId: string) => {
    unread.add(segmentId);
    if (unread.size === 1) void saveUnread();
  };
  const saveUnread = async () => {
    while (unread.size > 0 && !recordingStopped.signal.aborted) {
      if (isSilent(sessionDir)) await untilAnswering(sessionDir);
      else await sleep(UNREAD_RETRY_MS, undefined, { ref: false });
      const only = new Set(
        [...unread].filter(
          (id) =>
            // It may still be about to end.
            !busyClips.has(id) &&
            !isUnwanted(id) &&
            checkClipAudio(path.join(sessionDir, `clips/${id}.ogg`)) === "usable",
        ),
      );
      if (recordingStopped.signal.aborted || !only.size) continue;
      const saving = saveUnsavedClips(sessionId, runId, sessionDir, { only }).then(
        () => {
          if (!isSilent(sessionDir)) for (const id of only) unread.delete(id);
        },
        (error: unknown) => console.error(`[session] could not save clips of ${sessionId}:`, error),
      );
      uploads.add(saving);
      await saving;
      uploads.delete(saving);
    }
  };

  // How often a message said that recording went on after the bot was away.
  let resumes = 0;
  let ended: Promise<StopOutcome> | null = null;
  let markClosed!: (outcome: StopOutcome) => void;
  let markSettled!: (outcome: Promise<StopOutcome | null>) => void;
  const settled = new Promise<StopOutcome | null>((resolve) => (markSettled = resolve));
  const closed = new Promise<StopOutcome>((resolve) => (markClosed = resolve));
  // A failed shutdown stays registered (see releaseVoice), so it is retried.
  const endSession = async (): Promise<StopOutcome> => {
    // Before anything that needs the database, so that a restart while it is
    // down never resumes this recording. Again on every later try, in case the
    // disk refused it, with the same time.
    stopped ??= wentOnUntil();
    if (!closedInDatabase) {
      markStopped(sessionDir, stopped.endsAt, { recordedUntil: new Date(stopped.until) });
      if (!session.inVoice) {
        // Whoever ran /start hears of it now, so a restart needn't say it.
        noteFailedStart({ guildId, sessionId, runId, sessionDir });
        finishEnding.sessionId = undefined;
        finishEnding.unsure = true;
        finishEnding.failedStart = true;
        markJoined(whyNeverJoined);
      }
    }
    if (suspending) {
      // The process is shutting down and already saving the clips. Mark the
      // session closing so recovery finishes it after the restart instead of
      // resuming it.
      await Promise.allSettled(registrations);
      await beginSessionShutdown(sessionId, runId);
      await suspending;
      return "unknown";
    }
    try {
      const ending = ender.end();
      trackEnding(ending);
      await ending;
    } catch (error) {
      reportStop("unclosed");
      throw error;
    }
    ended ??= (async () => {
      removeUnfinishedShutdown(guildId, finishEnding);
      console.log(`[session] ended — ${guildId}:${sessionId}`);
      // Listed before reading, so an upload that ends meanwhile is read again.
      const left = uploadsLeft(sessionId);
      const outcome = session.inVoice
        ? await readStopOutcome(sessionId, sessionDir, whatWasHeard())
        : "unknown";
      reportStop(outcome);
      markClosed(outcome);
      const later = outcomeAfterUploads(left, sessionId, sessionDir, whatWasHeard());
      markSettled(later);
      void later.then((final) => {
        if (final) reportStop(final);
      });
      return outcome;
    })();
    return ended;
  };
  // One of its own errors must not keep it open, and /start refused, for ever.
  const giveUp = createShutdownFailures();
  const closeOrGiveUp = async (): Promise<StopOutcome> => {
    try {
      return await endSession();
    } catch (error) {
      if (!giveUp(error)) throw error;
      const cause = error instanceof SessionShutdownIncompleteError ? error.cause : error;
      await failProcessingRun(runId, `Session could not be closed: ${storedErrorMessage(cause)}`);
      console.error(
        `[session] gave up on closing ${guildId}:${sessionId} and marked it failed; ` +
          `any clips not yet saved remain in ${sessionDir}:`,
        errorForLog(cause),
      );
      removeUnfinishedShutdown(guildId, finishEnding);
      reportStop("failed");
      markClosed("failed");
      markSettled(Promise.resolve(null));
      return "failed";
    }
  };
  const finishEnding: FinishShutdown = async () => {
    if (session.inVoice) return { outcome: await closeOrGiveUp(), sessionId };
    // Nothing was recorded, so there is nothing that anyone should hear couldn't
    // be saved. The same as closeFailedStart, which never rejects either.
    try {
      await closeOrGiveUp();
      return { outcome: "nothing-open" };
    } catch (error) {
      console.error(
        `[session] could not close ${sessionId} yet, trying later:`,
        errorForLog(error),
      );
      return { outcome: "unlisted" };
    }
  };

  finishEnding.sessionId = sessionId;

  // For a process shutdown (a deploy or container restart): save the clips in
  // progress but leave the session open, so startup recovery rejoins voice and
  // the players' session carries on. A clip not saved before the process exits
  // keeps its file, and recovery saves it.
  let suspending: Promise<void> | null = null;
  const suspendSession = (): Promise<void> => {
    // Already ending: let that finish (recovery completes it if cut short).
    if (stopping && !suspending) return endSession().then(() => undefined);
    suspending ??= (async () => {
      strangerClips.stillHere();
      stopListening();
      await Promise.allSettled(registrations);
      // Without abort, which kills ffmpeg and cuts the clip short: a clip still
      // finishing when the process exits stays on disk for recovery.
      await finishActiveActivations(
        [...activeActivations].map(({ finish }) => ({ finish })),
        { abortGraceMs: 0 },
      );
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      markLeftVoice();
      await Promise.allSettled(uploads);
      console.log(`[session] suspended for shutdown — ${guildId}:${sessionId}`);
    })();
    return suspending;
  };

  let attaching = true;
  // Nobody Libby may record has been in the channel since the restart.
  let emptySinceRestart = false;
  // Everyone has left, and Libby waits for someone from the session to come back.
  // Others may come: nobody records them, and they are told once per wait.
  let waits = 0;
  let waitBegan = 0;
  let telling = false;
  let refusedToTell = false;
  // Who was there and being recorded, though silent, when this wait began.
  let recordedBefore: string[] = [];
  let toldIn = resumed?.waited?.toldIn ?? null;
  // Where the last return was said to people who had been told that.
  let backSaidIn: string | null = null;
  // Someone from the session was heard whom Discord doesn't show in the channel.
  let heardBack = false;
  let saidHeard = false;
  let heardTimer: ReturnType<typeof setTimeout> | undefined;
  // How many /starts for this campaign wait for her to record again.
  let carrying = 0;
  // Where the one who used it is, until she is there.
  let wantedChannel: string | null = null;
  // They were told that she keeps trying.
  let toldToWait = false;
  const isWaiting = () => !stopping && !heardBack && channelWatch.emptySince !== null;
  const campaign = () => {
    const name = remembered.record()?.campaignName ?? resumed?.campaignName;
    return name ? `**${escapeMarkdown(name)}**` : "this session";
  };
  const beginWait = () => {
    heardBack = false;
    clearTimeout(heardTimer);
    waitBegan = performance.now();
    if (voice.awaitPeople()) recordedBefore = company.present();
    noteWaiting(sessionDir, channelWatch.emptySince ?? Date.now(), toldIn);
  };
  // Libby records again, whoever is there.
  const endWait = () => {
    toldToWait = false;
    wantedChannel = null;
    waits++;
    refusedToTell = false;
    recordedBefore = [];
    backSaidIn = toldIn;
    toldIn = null;
    forgetWaiting(sessionDir);
    const channel = backSaidIn;
    // The /start that brought them back says it instead.
    if (!channel || carrying) return;
    void postUntilSent(
      `that ${sessionId} records everyone again`,
      () =>
        postToChannel(
          client,
          channel,
          `Someone from ${campaign()} is back, so Libby is recording again. That includes everyone in the voice channel.`,
        ),
      { wanted: () => !stopping && voice.mayRecord(), hopeless: isRefusedByDiscord },
    );
  };
  const sayBack = async () => {
    if (carrying) return;
    const saidIn = backSaidIn;
    const message = `Someone from ${campaign()} is back, so Libby is still recording it.`;
    try {
      const channel = await findNotificationChannel();
      // Unless it was said there already, with more.
      if (channel !== saidIn) await postToChannel(client, channel, message);
    } catch (error) {
      console.error("[session] could not post rejoin notice:", error);
    }
  };
  const tellOutsiders = async () => {
    const isThere = () => isWaiting() && whoIsThere() === "strangers";
    if (toldIn || telling || refusedToTell || !isThere()) return;
    if (connection.state.status !== VoiceConnectionStatus.Ready) return;
    telling = true;
    const wait = waits;
    try {
      // Someone may have been added to the campaign a moment ago.
      await within(remembered.refresh(), CONTROL_WAIT_MS, "reading who belongs to the session");
    } catch (error) {
      console.error("[session] going by the last list of the campaign's members:", error);
    }
    const message = () => {
      const present = company.present();
      const what = recordedBefore.some((id) => present.includes(id))
        ? "Libby has stopped recording you."
        : "Libby isn't recording you.";
      return `${what} She's still here for ${campaign()}, in case its players come back. To record your own session, use \`/start\`.`;
    };
    await postUntilSent(
      `that outsiders of ${sessionId} aren't recorded`,
      async () => {
        // Those people may not see the channel /start was run in.
        for (const channel of [channelWatch.channelId, await findNotificationChannel()]) {
          let takeBack: Awaited<ReturnType<typeof postToChannel>>;
          try {
            takeBack = await postToChannel(client, channel, message());
          } catch (error) {
            if (!isRefusedByDiscord(error)) throw error;
          }
          if (!takeBack) continue;
          if (wait === waits && !stopping) {
            toldIn = channel;
            noteWaiting(sessionDir, channelWatch.emptySince ?? Date.now(), toldIn);
            return;
          }
          // Posted so slowly that it isn't true any more.
          await takeBack().catch((error: unknown) =>
            console.error("[session] could not take back a message:", error),
          );
          return;
        }
        refusedToTell = true;
        console.error(`[session] no channel takes the message to outsiders of ${sessionId}`);
      },
      { wanted: () => wait === waits && isThere() },
    );
    telling = false;
    // They came back meanwhile, and left again.
    if (wait !== waits) void tellOutsiders();
  };
  // Someone is heard while the channel is empty as far as Discord told. When they
  // are from the session, they are back, and count for as long as they talk.
  const heardFrom = (userId: string): boolean => {
    meetMembers();
    // What they said just before they left may arrive after that.
    const late = performance.now() - waitBegan < LATE_PACKETS_MS;
    if (!isWaiting() || late || isBot(userId) || !company.knows(userId)) return false;
    heardBack = true;
    if (!voice.mayRecord()) {
      heardBack = false;
      return false;
    }
    stillHeard();
    // They may pause for longer than they count for.
    if (!saidHeard) void sayBack();
    saidHeard = true;
    return true;
  };
  const stillHeard = () => {
    channelWatch.heard();
    clearTimeout(heardTimer);
    heardTimer = setTimeout(() => {
      if (stopping || !heardBack) return;
      if (listening.size) stillHeard();
      else beginWait();
    }, HEARD_FOR_MS);
  };
  // For certain: someone nobody knows yet may be from the session.
  // Once someone asked for the session to go on, she isn't free for another one.
  const waitsForSure = () => isWaiting() && carrying === 0 && /empty|strangers/.test(whoIsThere());
  const mayJoin = (id: string) => {
    const channel = client.guilds.cache.get(guildId)?.channels.cache.get(id);
    if (!channel) return false;
    const allowed = client.user && channel.permissionsFor(client.user);
    return allowed?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) !== false;
  };
  // The channel to go to instead, while someone from the session is in it.
  const wantedNow = (): string | null => {
    if (wantedChannel === null || !mayJoin(wantedChannel)) return null;
    const there = humansIn(client.guilds.cache.get(guildId)?.channels.cache.get(wantedChannel));
    return there.some((id) => company.knows(id)) ? wantedChannel : null;
  };
  const carryOn = async (userId: string, theirChannel: string | null): Promise<CarriedOn> => {
    const moves = theirChannel !== null && theirChannel !== channelWatch.channelId;
    if (moves && !mayJoin(theirChannel)) return { outcome: "refused" };
    // Whoever may start it belongs to it, also an admin who doesn't play. It is
    // recorded only once they are there, or heard.
    company.meet([userId]);
    channelWatch.extend();
    carrying++;
    try {
      if (moves) {
        wantedChannel = theirChannel;
        voice.moveTo(theirChannel);
      }
      channelWatch.checkNow();
      const isThere = () =>
        theirChannel !== null ||
        client.guilds.cache.get(guildId)?.voiceStates.cache.get(userId)?.channelId;
      for (let waited = 0; ; waited += LOOK_MS) {
        if (stopping) return { outcome: "ended" };
        if (!isWaiting() && voice.mayRecord()) {
          const told = backSaidIn;
          const campaignChannel = await findNotificationChannel().catch(() => null);
          const tell = [told, campaignChannel].filter((id) => id !== null);
          return { outcome: "recording", tell, othersTold: told !== null };
        }
        if (!isThere() && waited >= UNSEEN_FOR_MS) return { outcome: "unseen" };
        const isReady = connection.state.status === VoiceConnectionStatus.Ready;
        if (moves && isReady && channelWatch.channelId !== theirChannel && waited >= MOVE_MS) {
          // Discord doesn't answer a request it refuses, as for a full channel.
          wantedChannel = null;
          voice.moveTo(channelWatch.channelId);
          return { outcome: "refused" };
        }
        if (waited >= CARRY_ON_MS) {
          toldToWait = true;
          return { outcome: "later" };
        }
        await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
      }
    } finally {
      carrying--;
    }
  };
  const makeWay = async (check: () => void): Promise<boolean> => {
    if (!waitsForSure()) return false;
    try {
      // Someone there may have been added to the campaign a moment ago.
      await within(remembered.refresh(), CONTROL_WAIT_MS, "reading who belongs to the session");
    } catch (error) {
      console.error("[session] going by the last list of the campaign's members:", error);
    }
    if (!waitsForSure()) return false;
    check();
    console.log(`[session] ending ${guildId}:${sessionId} for another recording`);
    endAndTell(
      `Everyone from the session had left and another recording is starting, so Libby stopped recording ${campaign()}.`,
    );
    return true;
  };
  // Stopped (and its grace timer cleared) by stopListening, whichever way the
  // session ends, so it never ends a session that already ended.
  const channelWatch = watchVoiceChannel(client, guildId, channelId, {
    graceMs: EMPTY_CHANNEL_GRACE_MS,
    ...(resumed?.waited && { emptySince: resumed.waited.since?.getTime() ?? Date.now() }),
    // Someone who is only heard makes the wait longer, but doesn't end it: nothing
    // would tell when they leave.
    counts: (waiting) =>
      waiting ? whoIsThere() === "known" && company.who() === "known" : !company.onlyOutsiders(),
    onGraceStart: (graceMs) => {
      if (!session.inVoice) {
        // Whoever comes later didn't ask for a recording.
        endEmpty();
        return;
      }
      beginWait();
      saidHeard = false;
      // Everyone may have left hours before the restart.
      if (attaching && resumed) emptySinceRestart = true;
      if (emptySinceRestart) return;
      const [name, time] = [campaign(), describeDuration(graceMs)];
      postToSessionChannel(
        // People who came during the last wait may still be there.
        company.onlyOutsiders()
          ? `Everyone from ${name} has left the voice channel, so Libby will stop recording it in ${time} unless someone from the session comes back.`
          : `Everyone left the voice channel, so Libby will stop recording ${name} in ${time} unless someone from the session comes back.`,
      ).catch((err: unknown) =>
        console.error("[session] could not post empty-channel notice:", err),
      );
    },
    onGraceCancel: () => {
      if (heardBack) {
        heardBack = false;
        clearTimeout(heardTimer);
        return;
      }
      // Away from voice, or not sure yet that this is someone from the
      // session: another message says so once Libby records again.
      const before = resumes;
      const records = voice.mayRecord();
      if (records) emptySinceRestart = false;
      if (connection.state.status !== VoiceConnectionStatus.Ready || !records) return;
      // This arrival settled it, and that message is on its way.
      if (resumes !== before) return;
      void sayBack();
    },
    // Recovery rejoins the channel the bot was in last. If this fails, the next
    // heartbeat saves it. Not one itself: she may not be back in voice yet.
    onMoved: (movedTo) => {
      wantedChannel = null;
      const changed = voiceChangedAt && msSince(voiceChangedAt) <= CHANGED_JUST_BEFORE_MS;
      voiceChangedAt = null;
      moved = changed ? null : { networking: networking(), at: momentAgo() };
      // They were heard in the channel she left.
      if (heardBack) beginWait();
      // Those who stay behind aren't with her any more.
      for (const [userId, activation] of listening) {
        if (isElsewhere(userId)) void activation.finish();
      }
      for (const [userId, stream] of awaitingPacket) if (isElsewhere(userId)) stream.destroy();
      saveRecordingChannel(sessionId, runId, movedTo).catch((err: unknown) =>
        console.error("[session] could not save the new voice channel:", err),
      );
    },
    onEmpty: () => {
      if (!session.inVoice) {
        endEmpty();
        return;
      }
      // They may be the session's people, and that is still being looked up.
      if (EMPTY_CHANNEL_GRACE_MS > 0 && whoIsThere() === "unsure") {
        channelWatch.checkNow();
        return;
      }
      // Only if it still had to be checked who was there. Otherwise Libby went on
      // recording whoever came, and their clips are the session's.
      if (voice.mustCheck()) startRemoving();
      if (toldToWait) endAndTell();
      else endEmpty();
    },
  });
  const endEmpty = () => {
    console.log("[session] voice channel empty, auto-ending");
    whyNeverJoined = "empty";
    endSession().catch((err: unknown) => console.error("[session] auto-end error:", err));
  };

  let notificationChannel: Promise<string | null> | null = null;
  const session: RecordingSession = {
    sessionId,
    campaignId,
    inVoice: resumed !== null,
    joined,
    segmentCount: 0,
    startedAt,
    voiceChannelId: () => channelWatch.channelId,
    isWaiting: waitsForSure,
    carryOn,
    makeWay,
    control: remembered,
    lastedMs,
    stopTold: () => stopTold,
    end: endSession,
    leftVoice,
    closed,
    settled,
    suspend: suspendSession,
    post: (message) => postToSessionChannel(message),
    postTo: (postChannelId) => (notificationChannel = Promise.resolve(postChannelId)),
  };
  setActiveSession(guildId, session);

  // Bots (music bots and the like) are not players. A member missing from
  // the cache is recorded, since we can't tell.
  const isBot = (userId: string) => voiceChannel.guild.members.cache.get(userId)?.user.bot === true;

  // When Libby is moved, Discord usually says so before her voice connection changes,
  // which until then still carries what is said in the channel she left.
  let moved: { networking: unknown; at: Moment } | null = null;
  // Not its status: a connection that mends itself is still to the old channel.
  const networking = (): unknown => Reflect.get(connection.state, "networking");
  let voiceChangedAt: Moment | null = null;
  connection.on("stateChange", (before, after) => {
    const now: unknown = Reflect.get(after, "networking");
    if (!now || now === Reflect.get(before, "networking")) return;
    // One that follows a move belongs to that move, not to the next.
    voiceChangedAt = moved ? null : momentAgo();
    moved = null;
  });
  const hearsOldChannel = (): boolean => {
    if (!moved) return false;
    // Should it never change, she goes by what Discord says of who is where.
    const waited = msSince(moved.at) >= CHANGE_VOICE_MS;
    if (networking() !== moved.networking || waited) moved = null;
    return moved !== null;
  };
  const ownGuild = () => client.guilds.cache.get(guildId);
  // Whether this person, who is heard, is in another voice channel than Libby.
  const isElsewhere = (userId: string): boolean => {
    const guild = ownGuild();
    const at = guild?.voiceStates.cache.get(userId)?.channelId ?? null;
    if (at === channelWatch.channelId) return false;
    if (hearsOldChannel()) return true;
    // While the gateway is down nobody's coming is heard, so what Discord last
    // said doesn't count.
    return at !== null && isGatewayUp(guild);
  };

  // The receiver emits "start" while handling the user's first packet, before
  // it hands that packet to subscribers, so subscribing here synchronously
  // records from the first packet. The clip is registered in Postgres
  // alongside the recording rather than before it.
  const speakingStartHandler = (userId: string) => {
    // Checked before anything else, a split included. When it settles who is
    // there, it resumes those already talking itself.
    if (stopping || isElsewhere(userId)) return;
    if (!voice.mayRecord() && !heardFrom(userId)) return;
    if (heardBack) stillHeard();
    const current = listening.get(userId);
    if (current) {
      // They paused for a moment, a good place to split a long clip.
      if (Date.now() >= current.splitAtMs) splitClip(userId, current);
      return;
    }
    if (isBot(userId) || restarts.mustWait(userId)) return;
    startClip(userId);
  };

  // Records someone whose clip failed while they were talking: Discord won't
  // say they "start" speaking until they pause. If they have, it will. The new
  // clip waits for their next packet, so it is dated by when they speak, and
  // none is left open when they had just finished.
  const resumeSpeaker = (userId: string) => {
    if (stopping || !voice.mayRecord() || isElsewhere(userId)) return;
    if (isBot(userId) || listening.has(userId) || awaitingPacket.has(userId)) return;
    if (!connection.receiver.speaking.users.has(userId) || restarts.mustWait(userId)) return;
    const stream = subscribe(connection, userId);
    awaitingPacket.set(userId, stream);
    stream.once("readable", () => {
      if (awaitingPacket.get(userId) !== stream) return;
      speakingStartHandler(userId);
      // Not taken by a clip: don't hold on to what they say.
      if (awaitingPacket.get(userId) === stream) stream.destroy();
    });
    stream.on("error", (err) => {
      // Once a clip has the stream, it reports this.
      if (awaitingPacket.get(userId) !== stream) return;
      logStreamError(userId, err);
    });
    stream.once("close", () => {
      if (awaitingPacket.get(userId) !== stream) return;
      awaitingPacket.delete(userId);
      resumeSpeaker(userId);
    });
  };
  const resumeSpeakers = () => {
    for (const userId of connection.receiver.speaking.users.keys()) resumeSpeaker(userId);
  };
  const restarts = new ClipRestarts(resumeSpeaker);
  const logStreamError = createStreamErrorLog();

  const startEncoder = (userId: string, segmentId: string): ClipEncoder | null => {
    // The disk may have gone since, or another may be in its place.
    try {
      makeClipFolder(sessionDir, true);
    } catch (error) {
      console.error(`[session] could not make the folder for clips again:`, error);
    }
    try {
      return spawnClipEncoder(
        path.join(sessionDir, `clips/${segmentId}.ogg`),
        `${userId}, ${segmentId}`,
      );
    } catch (error) {
      console.error(`[session] could not start an encoder (${userId}):`, error);
      return null;
    }
  };

  const splitClip = (userId: string, activation: ActiveActivation) => {
    if (stopping || !voice.mayRecord() || isElsewhere(userId)) return;
    if (!activation.receiving()) return;
    const segmentId = randomUUID();
    // Before the old clip ends, which goes on if there is no new one.
    const encoder = startEncoder(userId, segmentId);
    if (!encoder) {
      activation.splitAtMs = Date.now() + SPLIT_RETRY_MS;
      return;
    }
    recordClip(userId, segmentId, encoder, activation.handOver());
  };

  const startClip = (userId: string) => {
    const segmentId = randomUUID();
    const encoder = startEncoder(userId, segmentId);
    const awaiting = awaitingPacket.get(userId);
    if (!encoder) {
      heardAll = false;
      restarts.failed(userId, 0);
      // Closing the stream resumes them.
      if (awaiting) {
        // Heard, though not recorded: another connection wouldn't help.
        audioWatch.heard();
        awaiting.destroy();
      } else resumeSpeaker(userId);
      return;
    }
    awaitingPacket.delete(userId);
    recordClip(userId, segmentId, encoder, awaiting ?? subscribe(connection, userId));
  };

  const recordClip = (
    userId: string,
    segmentId: string,
    encoder: ClipEncoder,
    stream: AudioReceiveStream,
  ) => {
    // Every clip comes through here. In the same tick as its files appear, and
    // before a clip it was split from can finish, so nothing ever takes it for
    // one that was left behind.
    busyClips.add(segmentId);
    const stoppedTalking = unseen.add(segmentId, userId);
    const startsAt = new Date();
    // The clock may have been set back since the last one.
    lastClipAt = Math.max(lastClipAt, startsAt.getTime());
    startedHere.add(segmentId);
    company.recorded(userId);
    strangerClips.add(segmentId, userId);
    segmentCounter++;
    // Resolve a readable label for the transcript. Use the account username so it
    // matches the username stored for campaign members; fall back to the id.
    const username = voiceChannel.guild.members.cache.get(userId)?.user.username ?? userId;
    session.segmentCount = segmentCounter;

    const ref: SegmentRef = {
      segmentId,
      audioFile: `clips/${segmentId}.ogg`,
      timestamp: startsAt.toISOString(),
      userId,
      username,
    };
    const clipPath = path.join(sessionDir, ref.audioFile);
    // Until Postgres knows about the clip, this is what says whose it is.
    writeSidecar(clipPath, runId, ref);
    makeClipFile(clipPath);
    const registered = registerClip(
      () => registerAudioSegment(sessionId, runId, ref),
      recordingStopped.signal,
      segmentId,
    );
    registrations.add(registered);
    void registered.finally(() => registrations.delete(registered));

    const startedAtMs = performance.now();
    // First, so that it is decided before the clip is finished. After an outage
    // the answer comes late, and the clip may have begun before the session was
    // closed, so saveUnsavedClips decides.
    void registered.then((registration) => {
      if (registration !== "ended") return;
      if (!stopping) closedElsewhere = true;
      const atOnce = performance.now() - startedAtMs < REFUSED_AT_ONCE_MS;
      if (!closedElsewhere || !atOnce) return;
      begunTooLate.add(segmentId);
      noteUnwanted();
    });

    void registered.then(async (registration) => {
      if (registration === "registered") await removeSidecar(clipPath);
    });
    // A clip Postgres didn't register waits on disk with its sidecar.
    // saveUnsavedClips tries again when the session ends, and drops it only if
    // the session was deleted, or an admin stopped it before the clip began.
    const activation = startActivation(
      sessionDir,
      ref,
      encoder,
      stream,
      () => (voice.mayRecord() && !isElsewhere(userId) ? subscribe(connection, userId) : null),
      (error) => {
        // The clip goes on, but without the packet that couldn't be read.
        heardAll = false;
        logStreamError(userId, error);
      },
      async (endedAt, readable) => {
        // Nothing else says until when someone was there whom Discord doesn't show.
        if (channelWatch.emptySince !== null) {
          lastClipAt = Math.max(lastClipAt, Date.parse(endedAt));
        }
        const registration = await registered;
        if (begunTooLate.has(segmentId)) heardAll = false;
        if (isUnwanted(segmentId)) {
          await removeClip(sessionDir, segmentId);
          return;
        }
        if (registration !== "registered") {
          // Its row will say that someone spoke, unless it is set aside.
          heardAll = false;
          writeSidecar(clipPath, runId, { ...ref, endedAt });
          return;
        }
        if (!readable) {
          heardAll = false;
          saveLater(segmentId);
          return;
        }
        const upload = saveClip(sessionId, runId, clipPath, { ...ref, endedAt })
          .catch((error: unknown) => {
            if (isSilent(clipPath)) saveLater(segmentId);
            throw error;
          })
          .finally(() => {
            uploads.delete(upload);
            busyClips.delete(segmentId);
          });
        uploads.add(upload);
        trackUpload(sessionId, upload);
        await upload;
      },
      async (reason) => {
        if ((await registered) === "registered") {
          await discardAudioSegment(sessionId, runId, segmentId, reason);
        } else if (reason !== EMPTY_CLIP_REASON) heardAll = false;
        if (isUnwanted(segmentId)) await removeClip(sessionDir, segmentId);
      },
      (outcome) => {
        if (outcome === "encoded") return restarts.succeeded(userId);
        heardAll = false;
        if (outcome === "encoder failed") restarts.failed(userId, performance.now() - startedAtMs);
      },
      audioWatch.heard,
    );
    listening.set(userId, activation);
    activeActivations.add(activation);
    void activation.completed.finally(() => busyClips.delete(segmentId));
    // During a pause, leave it to their next "start", so the new clip is dated
    // by when they speak.
    let splitTimer: ReturnType<typeof setTimeout>;
    const splitAfter = (ms: number) => {
      splitTimer = setTimeout(() => {
        splitAfter(SPLIT_RETRY_MS);
        if (connection.receiver.speaking.users.has(userId)) splitClip(userId, activation);
      }, ms);
    };
    splitAfter(SPLIT_ANYWAY_MS);
    void activation.listening.finally(() => {
      stoppedTalking();
      clearTimeout(splitTimer);
      if (listening.get(userId) !== activation) return;
      listening.delete(userId);
      // If they still talk: it failed, or ended because nobody could be
      // recorded, which may be over already.
      resumeSpeaker(userId);
    });
    void activation.completed.finally(() => activeActivations.delete(activation));
    // The session was stopped elsewhere (the failures page, or deleted), so
    // recording stops at once rather than at the next heartbeat.
    void registered.then((registration) => {
      if ((registration !== "ended" && registration !== "refused") || stopping) return;
      console.log(`[session] ${guildId}:${sessionId} no longer records in Postgres, ending it`);
      endSession().catch((err: unknown) =>
        console.error("[session] closed-session end error:", err),
      );
    });
  };

  connection.receiver.speaking.on("start", speakingStartHandler);

  // Posts to the channel /start was run in, if the session has one.
  // Looked up once, at the start, so that a message about an outage doesn't
  // wait for a database the same outage took away.
  const findNotificationChannel = () => {
    notificationChannel ??= getProcessingRun(runId).then(
      (run) => run?.notificationChannelId ?? null,
    );
    return notificationChannel.catch((error: unknown) => {
      notificationChannel = null;
      throw error;
    });
  };
  findNotificationChannel().catch((err: unknown) =>
    console.error("[session] could not look up the notification channel yet:", err),
  );
  // Resolves to a function that deletes the message again.
  const postToSessionChannel = async (message: string) => {
    const notificationChannelId = await findNotificationChannel();
    if (!notificationChannelId) return;
    for (const id of new Set([notificationChannelId, channelId])) {
      try {
        const takeBack = await postToChannel(client, id, message);
        if (takeBack) return takeBack;
      } catch (error) {
        if (!isRefusedByDiscord(error)) throw error;
        console.error(`[session] channel ${id} refuses messages:`, error);
      }
    }
    // Somebody has to hear that nothing is being recorded.
    if (!startedBy) return;
    const posted = await client.users.send(startedBy, {
      content: message,
      allowedMentions: { parse: [] },
    });
    return () => posted.delete();
  };

  // The session was closed elsewhere (stopped from the admin failures page).
  const endClosedSession = () => {
    if (!stopping) closedElsewhere = true;
    whyNeverJoined = "closed";
    endSession().catch((err: unknown) => console.error("[session] closed-session end error:", err));
  };

  const company = trackSessionCompany(client, guildId, {
    ...(resumed ? { known: resumed.people } : {}),
    channelId: () => channelWatch.channelId,
    recording: () => connection.state.status === VoiceConnectionStatus.Ready && voice.mayRecord(),
    // Whoever arrives first after a long outage decides whether it goes on.
    onChange: () => {
      strangerClips.update();
      // They may have been heard before Discord said that they came.
      if (voice.mayRecord()) resumeSpeakers();
    },
  });
  // The campaign's members belong to the session whether or not they were there.
  let metRecord: RecordingControlRecord | null = null;
  // Also those taken out of the campaign since.
  const membersOnce = new Set<string>();
  const meetMembers = () => {
    const record = remembered.record();
    if (!record || record === metRecord) return;
    metRecord = record;
    for (const id of [...record.memberIds, record.dmId]) if (id) membersOnce.add(id);
    company.meet(record.memberIds);
    if (record.dmId) company.meet([record.dmId]);
  };

  const showWhetherRecording = (recording: boolean) => {
    const wanted = () => !stopping && (voice.awaySince() === null) === recording;
    void postUntilSent(
      `whether ${sessionId} is recording`,
      () => updateNotice(() => showRecording(client, runId, recording, wanted)),
      { wanted, hopeless: isRefusedByDiscord },
    );
  };

  const unseen = trackUnseenClips(company.knows);
  const strangerClips = trackStrangerClips(sessionDir, {
    knows: company.knows,
    // Nobody can tell guests from members before those are known. A session that
    // was never in voice isn't resumed, and its folder goes at once.
    guests: () => {
      if (!session.inVoice) return [];
      meetMembers();
      return metRecord && [...company.people()].filter((id) => !membersOnce.has(id));
    },
    removable: () => (everyoneKnown ? unseen.ofStrangers() : []),
  });

  // A clip the last process left may not say yet whose it is. That is asked
  // again, also while recording: later it decides about people whom nobody saw
  // come. Whoever waits meanwhile isn't recorded.
  let askTimer: ReturnType<typeof setTimeout> | undefined;
  let asks = 0;
  // How often in a row someone was found waiting, and whether they were told.
  let unsureLooks = 0;
  let saidUnsure = false;
  const whoIsThere = () => {
    if (heardBack) return "known";
    meetMembers();
    const who = company.who();
    if (who !== "empty" && isWaiting()) company.noteOutsiders();
    return who === "strangers" && !everyoneKnown ? "unsure" : who;
  };
  const askWhoWasThere = async () => {
    let away = false;
    try {
      const earlier = await listEarlierPeople(sessionId, sessionDir, startedHere);
      company.meet(earlier.people);
      lastClipAt = Math.max(lastClipAt, earlier.lastClipAt);
      everyoneKnown = earlier.complete;
    } catch (error) {
      away = isDatabaseUnreachable(error);
      console.error("[session] could not look up who was there before the restart:", error);
    }
    if (!stopping && everyoneKnown) void tellOutsiders();
    if (stopping || everyoneKnown) return;
    if (whoIsThere() !== "unsure" || voice.mayRecord()) {
      asks = 0;
      unsureLooks = 0;
    } else {
      if (!away && ++asks >= MAX_ASKS) {
        voice.unsureForGood();
        return;
      }
      if (++unsureLooks >= LOOKS_BEFORE_TELLING && !saidUnsure) void sayUnsure();
    }
    askAgain();
  };
  const sayUnsure = async () => {
    if (!resumed) return;
    saidUnsure = true;
    // The next return has to be announced, whatever was said before.
    restartNote?.forget();
    const waiting = () => !stopping && saidUnsure;
    await postUntilSent(
      `that it isn't known who is there — ${sessionId}`,
      async () => {
        const takeBack = await postToSessionChannel(unsureMessage(resumed.campaignName));
        // Posted so slowly that Libby records already and has said so.
        if (!waiting()) await takeBack?.();
      },
      { wanted: waiting, hopeless: isRefusedByDiscord },
    );
  };
  const askAgain = () => {
    askTimer = setTimeout(() => void askWhoWasThere(), ASK_AGAIN_MS);
  };
  if (!everyoneKnown) askAgain();

  // When recording began, until a heartbeat has saved it: the row has the time of
  // /start, and a restart would count the wait for voice.
  let unsavedStart: Date | null = null;

  // Started last: a connection that is already gone ends the session at once.
  const voice = superviseVoiceConnection(connection, `${guildId}:${sessionId}`, {
    notify: postToSessionChannel,
    gatewayUp: () => isGatewayUp(client.guilds.cache.get(guildId)),
    // The channel the bot was last in, if it was moved since the start.
    rejoinable: () => {
      const channels = client.guilds.cache.get(guildId)?.channels.cache;
      const target = channels?.get(wantedNow() ?? channelWatch.channelId);
      if (!target) return { lost: REMOVED_REASON };
      // Not channel.joinable: that is also false during a timeout. Null when
      // the bot's own member isn't cached, and then Discord decides.
      const allowed = client.user && target.permissionsFor(client.user);
      return allowed?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect]) === false
        ? { lost: DENIED_REASON }
        : { channelId: target.id };
    },
    stillOpen: () => isRecordingOpen(sessionId, runId),
    onClosed: endClosedSession,
    company: () => {
      // While she is out of voice this only decides whether to join.
      const isReady = connection.state.status === VoiceConnectionStatus.Ready;
      if (!isReady && wantedNow() !== null) return "known";
      const who = whoIsThere();
      if (who === "strangers") void tellOutsiders();
      return who;
    },
    waitsForPeople: () => channelWatch.emptySince !== null,
    onUnconfirmed: () => {
      // Their speakers may be others by now. What was said is saved as usual.
      for (const activation of activeActivations) void activation.finish();
      for (const stream of awaitingPacket.values()) stream.destroy();
    },
    ...(resumed && restartNote
      ? {
          restart: {
            awaySince: resumed.awaySince,
            campaignName: resumed.campaignName,
            alreadyAnnounced: restartNote.exists,
            // A session that is ending clears its directory.
            onAnnounced: () => {
              if (!stopping) restartNote.write();
            },
            onWarning: restartNote.forget,
          },
        }
      : {}),
    onResumed: (announced) => {
      if (announced) resumes++;
      emptySinceRestart = false;
      unsureLooks = 0;
      saidUnsure = false;
      company.admit();
      // Before she is in voice she never waits: an empty channel ends the session.
      if (session.inVoice) endWait();
      unseen.confirmed();
      strangerClips.update();
      if (!session.inVoice) unsavedStart = new Date();
      heartbeat.beatNow();
      if (session.inVoice) showWhetherRecording(true);
      // The receiver doesn't announce anyone again who was already talking.
      resumeSpeakers();
    },
    onAway: () => {
      heartbeat.beatNow();
      if (session.inVoice) showWhetherRecording(false);
    },
    onJoined: resumed
      ? undefined
      : () => {
          // From here on a restart resumes it.
          forgetStartUnderway(sessionDir);
          session.inVoice = true;
          session.startedAt = unsavedStart ?? new Date();
          strangerClips.update();
          markJoined(null);
        },
    onLost: (reason) => {
      // A /start that still waits hasn't noticed this session yet, and would
      // begin to record.
      if (reason === REMOVED_REASON) endStarts(guildId, "removed");
      if (reason === NO_ANSWER_REASON) endStarts(guildId, "unjoinable");
      if (!session.inVoice) {
        whyNeverJoined = whyLost(reason);
        endSession().catch((err: unknown) => console.error("[session] voice-lost end error:", err));
        return;
      }
      if (reason === STRANGERS_REASON) startRemoving();
      // Noted on disk before anyone is told.
      endSession().catch((err: unknown) => console.error("[session] voice-lost end error:", err));
      void postUntilSent(
        `the end of ${sessionId}`,
        () =>
          postToSessionChannel(
            reason === NOT_RESUMED_REASON
              ? notResumedMessage(resumed?.campaignName ?? null)
              : voiceLostNotice(reason),
          ),
        { hopeless: isRefusedByDiscord },
      );
    },
  });

  // Tells Postgres the recording is alive while the bot is in voice or has
  // not been away from it for long, so a long session is never taken for a
  // lost one (stalledRecordingSql). A session closed elsewhere meanwhile is
  // ended here too. The beat also says whether nothing is being recorded, for
  // the pages.
  const heartbeat = startRecordingHeartbeat({
    label: `${guildId}:${sessionId}`,
    inVoice: () => connection.state.status === VoiceConnectionStatus.Ready,
    beat: async () => {
      strangerClips.stillHere();
      const joinedAt = unsavedStart;
      const recording = await recordRecordingHeartbeat(sessionId, runId, {
        channelId: channelWatch.channelId,
        voiceLostAt: voice.awaySince(),
        ...(joinedAt && { startedAt: joinedAt }),
      });
      if (unsavedStart === joinedAt) unsavedStart = null;
      return recording;
    },
    onSessionGone: endClosedSession,
  });
  const whyLost = (reason: string): StartEnd => {
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return "gone";
    if (reason === DENIED_REASON) return "denied";
    // Someone may have deleted the channel instead.
    return reason === REMOVED_REASON && guild.channels.cache.has(channelWatch.channelId)
      ? "removed"
      : "unjoinable";
  };

  // After the channel watch, which follows the bot if it was moved meanwhile.
  const stopWatchingGateway = watchGatewaySessions(client, guildId, {
    onLost: () => {
      unseen.gatewayLost();
      strangerClips.update();
    },
    onReplayed: unseen.gatewayBack,
    onGuildGone: voice.guildGone,
    onVoiceReplaced: (inChannel, lostAt) => {
      // Known already, unless Discord alone had an outage.
      unseen.gatewayLost();
      unseen.gatewayBack();
      // A voice drop noticed this late still starts a check.
      company.doubt(NEW_GATEWAY_SESSION_LEAD_MS);
      // Discord says who is there, and that they aren't.
      if (heardBack && channelWatch.emptySince !== null) beginWait();
      voice.voiceReplaced(inChannel, lostAt);
    },
  });

  // Tells people when Libby is in voice but gets no audio.
  const audioWatch = watchForAudio({
    bot: () => {
      const guild = client.guilds.cache.get(guildId);
      return (client.user && guild?.voiceStates.cache.get(client.user.id)) ?? null;
    },
    people: () => {
      const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelWatch.channelId);
      return channel?.isVoiceBased() ? [...channel.members.values()] : [];
    },
    connected: () => connection.state.status === VoiceConnectionStatus.Ready,
    recording: () => voice.isRecording() && isGatewayUp(client.guilds.cache.get(guildId)),
    reconnect: voice.reconnect,
    warn: (message, wanted) =>
      void postUntilSent(
        `that no audio reaches ${sessionId}`,
        async () => {
          const takeBack = await postToSessionChannel(message);
          // Posted so slowly that it is no longer true.
          if (!wanted()) await takeBack?.();
        },
        { wanted, hopeless: isRefusedByDiscord },
      ),
  });

  // After everything it may call is set up. A resumed session whose channel is
  // already empty starts its grace period here.
  channelWatch.checkNow();
  attaching = false;
  if (resumed) saveEarlierClips();

  console.log(`[session] attached — ${guildId}:${sessionId}`);
}
