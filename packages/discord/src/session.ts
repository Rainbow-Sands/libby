import type { Client, VoiceBasedChannel } from "discord.js";
import { EndBehaviorType, VoiceConnectionStatus } from "@discordjs/voice";
import { getProcessingRun, recordRecordingHeartbeat } from "@rainbot/db";
import prism from "prism-media";
import { mkdirSync } from "fs";
import { rm } from "node:fs/promises";
import path from "path";
import { randomUUID } from "node:crypto";
import {
  getActiveSession,
  getUnfinishedShutdown,
  setActiveSession,
  setUnfinishedShutdown,
} from "./recording.ts";
import { createSessionEnder } from "./session-end.ts";
import { closeRecordingNotice } from "./recording-notice.ts";
import { startRecordingHeartbeat } from "./recording-heartbeat.ts";
import { finishActiveActivations, type FinalizableActivation } from "./session-shutdown.ts";
import { CHANNELS, SAMPLE_RATE, spawnClipEncoder } from "./clip-encoder.ts";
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
  hasMeaningfulAudio,
  removeSavedClips,
  saveUnsavedClips,
  sidecarPath,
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
// One 20ms frame of silence, substituted for a packet the decoder couldn't
// parse so a single bad packet doesn't leave an audible gap or resync issue.
const SILENT_FRAME = Buffer.alloc(FRAME_SIZE * CHANNELS * 2);
interface ActiveActivation extends Required<FinalizableActivation> {
  // Settles once the clip stops receiving audio, before it is finalized.
  listening: Promise<void>;
  completed: Promise<void>;
}

function startActivation(
  sessionDir: string,
  ref: SegmentRef,
  connection: RecordingVoiceConnection,
  onDone: (endedAt: string) => Promise<void>,
  onDiscard: (reason: string) => Promise<void>,
): ActiveActivation {
  const outputPath = path.join(sessionDir, ref.audioFile);

  const audioStream = connection.receiver.subscribe(ref.userId, {
    end: { behavior: EndBehaviorType.AfterSilence, duration: CLIP_END_SILENCE_MS },
  });
  // The receiver drops this user's subscription when the stream closes, so a
  // new activation can subscribe from then on.
  const listening = new Promise<void>((resolve) => audioStream.once("close", () => resolve()));
  // Keeps the clip in step with the real clock across short pauses, so
  // Whisper's in-clip timestamps place each utterance correctly.
  const gapFiller = new OpusGapFiller();

  const ffmpegProcess = spawnClipEncoder(outputPath, `${ref.userId}, ${ref.segmentId}`);

  ffmpegProcess.on("error", (err) => console.error(`ffmpeg error (${ref.userId}):`, err));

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
  // decoder flush before closing ffmpeg's stdin. This also handles session
  // shutdown, when AfterSilence has not had a chance to end the stream.
  const finish = (): Promise<void> => {
    if (!finishing) {
      finishing = true;
      markEnded();
      audioStream.pause();
      audioStream.unpipe(gapFiller);
      gapFiller.stopFilling();

      let packet: Buffer | null;
      while ((packet = audioStream.read() as Buffer | null) !== null) {
        gapFiller.write(packet);
      }

      audioStream.destroy();
      if (opusDecoder.destroyed) {
        endFfmpegInput();
      } else {
        // Ends the decoder through the pipe once queued packets are through.
        gapFiller.end();
      }
    }
    return completed;
  };

  // A receiver-level error means no more audio will ever arrive for this
  // activation (unlike a per-packet decode error) — finalize the clip.
  audioStream.on("error", (err) => {
    console.error(`audio stream error (${ref.userId}):`, err);
    void finish();
  });
  audioStream.on("end", () => {
    finishing = true;
    // The stream ends only after the silence that closes a clip.
    markEnded(CLIP_END_SILENCE_MS);
  });
  audioStream.on("close", () => {
    if (!finishing) void finish();
  });

  audioStream.pipe(gapFiller);
  gapFiller.pipe(opusDecoder! as any);

  // Used only when finalizing has overrun its deadline. A killed ffmpeg
  // closes with a signal, so the clip takes the discard path below.
  const abort = () => {
    if (ffmpegProcess.exitCode === null && ffmpegProcess.signalCode === null) {
      ffmpegProcess.kill("SIGKILL");
    }
  };

  ffmpegProcess.on("close", async (code, signal) => {
    try {
      if (code === 0 && hasMeaningfulAudio(outputPath)) {
        markEnded();
        await onDone(endedAt!);
      } else {
        await onDiscard(
          code === 0
            ? "Audio clip did not contain meaningful data"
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

  return { listening, completed, finish, abort };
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
  // Activations still receiving audio, by user, and every activation that has
  // not finished uploading yet.
  const listening = new Map<string, ActiveActivation>();
  const activeActivations = new Set<ActiveActivation>();
  // Segments whose clip is still being recorded, encoded or uploaded, and
  // the uploads in progress.
  const pendingSegments = new Set<string>();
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
    connection.receiver.speaking.off("start", speakingStartHandler);
    // Nothing said from now on is recorded, however long the database takes
    // to close the session. What was already said is kept.
    for (const activation of activeActivations) void activation.finish();
  };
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
      // Until the session is closed, /stop joins (or retries) this shutdown.
      setUnfinishedShutdown(guildId, { sessionId, retry: endSession });
      // Recording has stopped, whatever happens to the rest of the shutdown.
      void closeRecordingNotice(client, runId, Date.now() - startedAt.getTime());
    },
    waitForUploads: async (saved) => {
      await Promise.allSettled([...uploads].map((upload) => upload.then(saved)));
    },
    saveLeftoverClips: async (limit) => {
      await saveUnsavedClips(sessionId, runId, sessionDir, { skip: pendingSegments, limit });
    },
    finishShutdown: () => finishSessionShutdown(sessionId, runId),
    removeSavedClips: () => removeSavedClips(sessionId, sessionDir),
  });

  let ended = false;
  // A failed shutdown stays registered (see releaseVoice), so it can be retried.
  const endSession = async (): Promise<void> => {
    if (suspending) {
      // The process is shutting down and already saving the clips. Mark the
      // session closing so recovery finishes it after the restart instead of
      // resuming it.
      await Promise.allSettled(registrations);
      await beginSessionShutdown(sessionId, runId);
      await suspending;
      return;
    }
    await ender.end();
    if (ended) return;
    ended = true;
    if (getUnfinishedShutdown(guildId)?.retry === endSession) setUnfinishedShutdown(guildId, null);
    console.log(`[session] ended — ${guildId}:${sessionId}`);
  };

  // For a process shutdown (a deploy or container restart): save the clips in
  // progress but leave the session open, so startup recovery rejoins voice and
  // the players' session carries on. A clip not saved before the process exits
  // keeps its file, and recovery saves it.
  let suspending: Promise<void> | null = null;
  const suspendSession = (): Promise<void> => {
    // Already ending: let that finish (recovery completes it if cut short).
    if (stopping && !suspending) return endSession();
    suspending ??= (async () => {
      stopListening();
      await Promise.allSettled(registrations);
      // Without abort, which kills ffmpeg and discards the clip: a clip still
      // finishing when the process exits stays on disk for recovery.
      await finishActiveActivations(
        [...activeActivations].map(({ finish }) => ({ finish })),
        { abortGraceMs: 0 },
      );
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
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
    suspend: suspendSession,
  });

  // The receiver emits "start" while handling the user's first packet, before
  // it hands that packet to subscribers, so subscribing here synchronously
  // records from the first packet. The clip is registered in Postgres
  // alongside the recording rather than before it.
  const speakingStartHandler = (userId: string) => {
    if (stopping || listening.has(userId)) return;
    // Bots (music bots and the like) are not players. A member missing from
    // the cache is recorded, since we can't tell.
    if (voiceChannel.guild.members.cache.get(userId)?.user.bot) return;

    const segmentId = randomUUID();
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
    const activation = startActivation(
      sessionDir,
      ref,
      connection,
      async (endedAt) => {
        const registration = await registered;
        if (registration !== "registered") {
          writeSidecar(clipPath, runId, { ...ref, endedAt });
          return;
        }
        const upload = completeAudioSegment(sessionId, runId, clipPath, {
          ...ref,
          endedAt,
        }).finally(() => {
          uploads.delete(upload);
          pendingSegments.delete(segmentId);
        });
        uploads.add(upload);
        await upload;
      },
      async (reason) => {
        if ((await registered) === "registered") {
          await discardAudioSegment(sessionId, runId, segmentId, reason);
        }
      },
    );
    listening.set(userId, activation);
    activeActivations.add(activation);
    pendingSegments.add(segmentId);
    void activation.completed.finally(() => pendingSegments.delete(segmentId));
    void activation.listening.finally(() => {
      if (listening.get(userId) === activation) listening.delete(userId);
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
