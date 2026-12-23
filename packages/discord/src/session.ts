import type { Client, VoiceBasedChannel } from "discord.js";
import { type AudioReceiveStream, EndBehaviorType, VoiceConnectionStatus } from "@discordjs/voice";
import { getProcessingRun, recordRecordingHeartbeat } from "@rainbot/db";
import prism from "prism-media";
import { mkdirSync } from "fs";
import { rm } from "node:fs/promises";
import path from "path";
import { randomUUID } from "node:crypto";
import {
  addUnfinishedShutdown,
  getActiveSession,
  setActiveSession,
  removeUnfinishedShutdown,
  type ShutdownResult,
} from "./recording.ts";
import { createSessionEnder } from "./session-end.ts";
import { closeRecordingNotice } from "./recording-notice.ts";
import {
  EMPTY_CLIP_REASON,
  readStopOutcome,
  SAVING_NOTE,
  type StopOutcome,
} from "./stop-outcome.ts";
import { outcomeAfterUploads, reportOutcome } from "./stop-report.ts";
import { startRecordingHeartbeat } from "./recording-heartbeat.ts";
import { ClipRestarts } from "./clip-restarts.ts";
import { createStreamErrorLog } from "./stream-error-log.ts";
import { finishActiveActivations, type FinalizableActivation } from "./session-shutdown.ts";
import { CHANNELS, SAMPLE_RATE, spawnClipEncoder, type ClipEncoder } from "./clip-encoder.ts";
import { OpusGapFiller } from "./gap-filler.ts";
import {
  joinRecordingVoiceChannel,
  superviseVoiceConnection,
  voiceLostNotice,
  type RecordingVoiceConnection,
} from "./voice-connection.ts";
import { describeDuration, watchVoiceChannel } from "./voice-channel-watch.ts";
import { EMPTY_CHANNEL_GRACE_MS } from "./env.ts";
import {
  busyClips,
  hasMeaningfulAudio,
  removeSavedClips,
  saveUnsavedClips,
  sidecarPath,
  trackUpload,
  uploadsLeft,
  writeSidecar,
} from "./clip-files.ts";
import { registerClip, type Registration } from "./clip-registration.ts";
import {
  beginSessionShutdown,
  completeAudioSegment,
  discardAudioSegment,
  finishSessionShutdown,
  registerAudioSegment,
  type SegmentRef,
} from "@rainbot/worker";

const FRAME_SIZE = 960; // 20ms at 48kHz — Discord's standard Opus frame duration
// A clip ends after this long without packets from its speaker.
const CLIP_END_SILENCE_MS = 2000;
// Someone who never stops for that long gets a new clip at their first short
// pause after SPLIT_AT_PAUSE_MS, or mid-word at SPLIT_ANYWAY_MS. It bounds what
// one bad clip can lose, and lets long speeches be transcribed as they go.
export const SPLIT_AT_PAUSE_MS = 5 * 60_000;
export const SPLIT_ANYWAY_MS = 10 * 60_000;
// When the new clip's encoder can't start, the old clip goes on this long
// before another try.
export const SPLIT_RETRY_MS = 30_000;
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
  // Receives the speaker's audio, and subscribes again after a stream error.
  firstStream: AudioReceiveStream,
  resubscribe: () => AudioReceiveStream,
  onStreamError: (error: Error) => void,
  onDone: (endedAt: string) => Promise<void>,
  onDiscard: (reason: string) => Promise<void>,
  // Called once the clip is encoded, or before it stops listening: as soon as
  // its encoder fails, or once none of the speaker's packets could be read for
  // as long as a silence that ends a clip.
  onOutcome: (outcome: "encoded" | "encoder failed" | "unreadable") => void,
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
    if (streamFailed && !finishing) {
      listenTo(resubscribe());
      return;
    }
    if (!finishing) void finish();
    resolveListening();
  };

  // A stream times the silence that ends a clip only from its first packet, so
  // until then the clip does, from the last packet of the stream before.
  let lastPacketAt = Date.now();
  let noPacketTimer: ReturnType<typeof setTimeout> | undefined;
  const onPacket = () => {
    lastPacketAt = Date.now();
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
      Math.max(0, lastPacketAt + CLIP_END_SILENCE_MS - Date.now()),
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
      if (hasMeaningfulAudio(outputPath)) {
        markEnded();
        await onDone(endedAt!);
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

export function attachRecordingSession(
  client: Client,
  voiceChannel: VoiceBasedChannel,
  guildId: string,
  channelId: string,
  sessionId: string,
  runId: string,
  sessionDir: string,
  campaignId: string,
  initialSegmentCount = 0,
  startedAt = new Date(),
  resumed = false,
): void {
  mkdirSync(path.join(sessionDir, "clips"), { recursive: true });

  const connection = joinRecordingVoiceChannel(
    {
      channelId,
      guildId,
      adapterCreator: voiceChannel.guild.voiceAdapterCreator as any,
      selfDeaf: false,
    },
    sessionId,
  );

  let segmentCounter = initialSegmentCount;
  // Before a restart, clips may have been lost that nobody knows of.
  let heardAll = !resumed;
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

  // Set once shutdown starts: no new activations from then on.
  let stopping = false;
  const stopListening = () => {
    stopping = true;
    recordingStopped.abort();
    channelWatch.stop();
    stopSupervising();
    stopHeartbeat();
    restarts.stop();
    for (const stream of awaitingPacket.values()) stream.destroy();
    connection.receiver.speaking.off("start", speakingStartHandler);
    // Nothing said from now on is recorded, however long the database takes
    // to close the session. What was already said is kept.
    for (const activation of activeActivations) void activation.finish();
  };
  let markLeftVoice!: () => void;
  const leftVoice = new Promise<void>((resolve) => (markLeftVoice = resolve));
  // The notice is edited when recording stops and again when it is known what
  // became of the session, one edit at a time so the last word stays.
  let recordedMs = 0;
  let noticeUpdates: Promise<void> = Promise.resolve();
  const updateNotice = (update: () => Promise<unknown>) => {
    noticeUpdates = noticeUpdates.then(update).then(() => undefined);
  };
  const reportStop = (outcome: StopOutcome) =>
    updateNotice(() =>
      reportOutcome(client, { runId, sessionId }, outcome, { durationMs: recordedMs }),
    );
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
      recordedMs = Date.now() - startedAt.getTime();
      updateNotice(() =>
        closeRecordingNotice(client, runId, SAVING_NOTE, { durationMs: recordedMs }),
      );
      markLeftVoice();
    },
    waitForUploads: async (saved) => {
      await Promise.allSettled([...uploads].map((upload) => upload.then(saved)));
    },
    saveLeftoverClips: async (limit) => {
      await saveUnsavedClips(sessionId, runId, sessionDir, { skip: busyClips, limit });
    },
    finishShutdown: () => finishSessionShutdown(sessionId, runId),
    removeSavedClips: () => removeSavedClips(sessionId, sessionDir),
  });

  let ended: Promise<StopOutcome> | null = null;
  let markClosed!: (outcome: StopOutcome) => void;
  let markSettled!: (outcome: Promise<StopOutcome | null>) => void;
  const settled = new Promise<StopOutcome | null>((resolve) => (markSettled = resolve));
  const closed = new Promise<StopOutcome>((resolve) => (markClosed = resolve));
  // A failed shutdown stays registered (see releaseVoice), so it is retried.
  const endSession = async (): Promise<StopOutcome> => {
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
      await ender.end();
    } catch (error) {
      reportStop("unclosed");
      throw error;
    }
    ended ??= (async () => {
      removeUnfinishedShutdown(guildId, finishEnding);
      console.log(`[session] ended — ${guildId}:${sessionId}`);
      // Listed before reading, so an upload that ends meanwhile is read again.
      const left = uploadsLeft(sessionId);
      const outcome = await readStopOutcome(sessionId, sessionDir, { heardAll });
      reportStop(outcome);
      markClosed(outcome);
      const later = outcomeAfterUploads(left, sessionId, sessionDir, { heardAll });
      markSettled(later);
      void later.then((final) => {
        if (final) reportStop(final);
      });
      return outcome;
    })();
    return ended;
  };
  const finishEnding = async (): Promise<ShutdownResult> => {
    return { outcome: await endSession(), sessionId };
  };

  // For a process shutdown (a deploy or container restart): save the clips in
  // progress but leave the session open, so startup recovery rejoins voice and
  // the players' session carries on. A clip not saved before the process exits
  // keeps its file, and recovery saves it.
  let suspending: Promise<void> | null = null;
  const suspendSession = (): Promise<void> => {
    // Already ending: let that finish (recovery completes it if cut short).
    if (stopping && !suspending) return endSession().then(() => undefined);
    suspending ??= (async () => {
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

  // Stopped (and its grace timer cleared) by stopListening, whichever way the
  // session ends, so it never ends a session that already ended.
  const channelWatch = watchVoiceChannel(client, guildId, channelId, {
    graceMs: EMPTY_CHANNEL_GRACE_MS,
    onGraceStart: (graceMs) => {
      postToSessionChannel(
        `Everyone left the voice channel, so Libby will stop recording in ${describeDuration(graceMs)} unless someone rejoins.`,
      ).catch((err: unknown) =>
        console.error("[session] could not post empty-channel notice:", err),
      );
    },
    onGraceCancel: () => {
      postToSessionChannel("Someone's back, so Libby is still recording.").catch((err: unknown) =>
        console.error("[session] could not post rejoin notice:", err),
      );
    },
    onEmpty: () => {
      console.log("[session] voice channel empty, auto-ending");
      endSession().catch((err: unknown) => console.error("[session] auto-end error:", err));
    },
  });

  setActiveSession(guildId, {
    sessionId,
    campaignId,
    segmentCount: initialSegmentCount,
    startedAt,
    end: endSession,
    leftVoice,
    closed,
    settled,
    suspend: suspendSession,
  });

  // The receiver emits "start" while handling the user's first packet, before
  // it hands that packet to subscribers, so subscribing here synchronously
  // records from the first packet. The clip is registered in Postgres
  // alongside the recording rather than before it.
  const speakingStartHandler = (userId: string) => {
    if (stopping) return;
    const current = listening.get(userId);
    if (current) {
      // They paused for a moment, a good place to split a long clip.
      if (Date.now() >= current.splitAtMs) splitClip(userId, current);
      return;
    }
    // Bots (music bots and the like) are not players. A member missing from
    // the cache is recorded, since we can't tell.
    if (voiceChannel.guild.members.cache.get(userId)?.user.bot) return;
    if (restarts.mustWait(userId)) return;
    startClip(userId);
  };

  // Records someone whose clip failed while they were talking: Discord won't
  // say they "start" speaking until they pause. If they have, it will. The new
  // clip waits for their next packet, so it is dated by when they speak, and
  // none is left open when they had just finished.
  const resumeSpeaker = (userId: string) => {
    if (stopping || listening.has(userId) || awaitingPacket.has(userId)) return;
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
  const restarts = new ClipRestarts(resumeSpeaker);
  const logStreamError = createStreamErrorLog();

  const startEncoder = (userId: string, segmentId: string): ClipEncoder | null => {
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
    if (stopping || !activation.receiving()) return;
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
      if (awaiting) awaiting.destroy();
      else resumeSpeaker(userId);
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
    segmentCounter++;
    // Resolve a readable label for the transcript. Use the account username so it
    // matches the username stored for campaign members; fall back to the id.
    const username = voiceChannel.guild.members.cache.get(userId)?.user.username ?? userId;
    const session = getActiveSession(guildId);
    if (session) session.segmentCount = segmentCounter;

    const ref: SegmentRef = {
      segmentId,
      audioFile: `clips/${segmentId}.ogg`,
      timestamp: new Date().toISOString(),
      userId,
      username,
    };
    const clipPath = path.join(sessionDir, ref.audioFile);
    // Until Postgres knows about the clip, this is what says whose it is.
    writeSidecar(clipPath, runId, ref);
    const registered = registerClip(
      () => registerAudioSegment(sessionId, runId, ref),
      recordingStopped.signal,
      segmentId,
    );
    registrations.add(registered);
    void registered.finally(() => registrations.delete(registered));

    void registered.then(async (registration) => {
      if (registration !== "registered") return;
      await rm(sidecarPath(clipPath), { force: true }).catch((error: unknown) =>
        console.error(`[session] could not remove the sidecar of ${segmentId}:`, error),
      );
    });
    // A clip Postgres didn't register waits on disk with its sidecar.
    // saveUnsavedClips tries again when the session ends, and drops it only if
    // the session was deleted, or stopped before the clip began.
    const startedAtMs = Date.now();
    // Set when the clip ended though its speaker may still be talking.
    let cutShort = false;
    const activation = startActivation(
      sessionDir,
      ref,
      encoder,
      stream,
      () => subscribe(connection, userId),
      (error) => {
        // The clip goes on, but without the packet that couldn't be read.
        heardAll = false;
        logStreamError(userId, error);
      },
      async (endedAt) => {
        const registration = await registered;
        if (registration !== "registered") {
          // Its row will say that someone spoke, unless it is set aside.
          heardAll = false;
          writeSidecar(clipPath, runId, { ...ref, endedAt });
          return;
        }
        const upload = completeAudioSegment(sessionId, runId, clipPath, {
          ...ref,
          endedAt,
        }).finally(() => {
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
      },
      (outcome) => {
        if (outcome === "encoded") return restarts.succeeded(userId);
        cutShort = true;
        heardAll = false;
        if (outcome === "encoder failed") restarts.failed(userId, Date.now() - startedAtMs);
      },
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
      clearTimeout(splitTimer);
      if (listening.get(userId) !== activation) return;
      listening.delete(userId);
      if (cutShort) resumeSpeaker(userId);
    });
    void activation.completed.finally(() => activeActivations.delete(activation));
    // The session was stopped elsewhere (the failures page, or deleted), so
    // recording stops at once rather than at the next heartbeat.
    void registered.then((registration) => {
      if (registration !== "refused" || stopping) return;
      console.log(`[session] ${guildId}:${sessionId} no longer records in Postgres, ending it`);
      endSession().catch((err: unknown) =>
        console.error("[session] closed-session end error:", err),
      );
    });
  };

  connection.receiver.speaking.on("start", speakingStartHandler);

  // Posts to the channel /start was run in, if the session has one.
  const postToSessionChannel = async (message: string) => {
    const notificationChannelId = (await getProcessingRun(runId))?.notificationChannelId;
    if (!notificationChannelId) return;
    const channel = await client.channels.fetch(notificationChannelId);
    if (channel?.isSendable()) {
      await channel.send({ content: message, allowedMentions: { parse: [] } });
    }
  };

  // Tells Postgres the recording is alive while the bot is in voice, so a
  // long session is never taken for a lost one (stalledRecordingSql). A
  // session closed elsewhere meanwhile is ended here too.
  const stopHeartbeat = startRecordingHeartbeat({
    label: `${guildId}:${sessionId}`,
    inVoice: () => connection.state.status === VoiceConnectionStatus.Ready,
    beat: () => recordRecordingHeartbeat(sessionId, runId),
    onSessionGone: () => {
      endSession().catch((err: unknown) =>
        console.error("[session] closed-session end error:", err),
      );
    },
  });

  // Started last: a connection that is already gone ends the session at once.
  const stopSupervising = superviseVoiceConnection(connection, `${guildId}:${sessionId}`, {
    notify: postToSessionChannel,
    onLost: (reason) => {
      postToSessionChannel(voiceLostNotice(reason)).catch((err: unknown) =>
        console.error("[session] could not post voice status:", err),
      );
      endSession().catch((err: unknown) => console.error("[session] voice-lost end error:", err));
    },
  });

  // After everything it may call is set up. A resumed session whose channel is
  // already empty starts its grace period here.
  channelWatch.checkNow();

  console.log(`[session] attached — ${guildId}:${sessionId}`);
}
