import {
  ROOM_RECORDING_GONE,
  STUCK_PROCESSING_MS,
  STUCK_RECORDING_MS,
  audioLimit,
  recordingStallMs,
  type AiSettingsWait,
  type FailedSessionClips,
  type FailedWorldUpdate,
  type HandledWorldUpdate,
  type SessionProblem,
  type StorageOutage,
  type StoppedCampaignWork,
  type StuckWorldUpdate,
  type UndeletedClipsProblem,
  type UnusedClipsProblem,
} from "@rainbot/db";
import { keptUntil } from "$lib/audio-kept";
import type { AiBusyView, AiOutageView, AiSlowView } from "./ai-outages";
import { goneTracksNote, ifNoneWorks, unsplitTracksConfirm } from "$lib/transcript-gaps";
import {
  sessionTitle,
  sessionWaitNotice,
  worldPassedMessage,
  type SessionName,
} from "$lib/sessions";
import {
  alsoFindTracks,
  audioExpiredFix,
  audioNotFoundFix,
  missingClipsFixes,
  clipFailureFix,
  UNSAVED_CLIPS_FIX,
  waitingClipsFix,
  describeSessionFailure,
  isSessionExpired,
  bothFixes,
  breakingTracksFix,
  unreadRecordingsFix,
  type FailureFix,
  type SessionFailureReason,
} from "./session-failure";

// When the page lists something as stuck, which nothing else on it says.
const HOUR_MS = 3_600_000;
const stuckRule = (what: "session" | "world update") =>
  `Libby lists a ${what} here after ${STUCK_PROCESSING_MS / HOUR_MS} hours without progress.`;

// What the admin failures page shows for one problem: a plain-language reason,
// the step it happened in, what to fix, and the one action the session page
// would offer.
//
// Nothing Libby resumes by herself gets an action: holds for the AI settings
// or an outage, and world updates still within their attempts, show only
// their state. A failed run or world update is a real failure (its retries
// are used up, or retrying can't fix it), so it shows the cause, what to
// change, and one "Run again" for after the fix. Lost audio gets "Finish
// without lost clips", and stuck runs their own actions.

export interface ProblemRetry {
  // The form action the retry posts to: one of the session page's own
  // retries, or for a stuck session one of the failures page's.
  action:
    | "retryFailedTranscriptions"
    | "regenerate"
    | "regenerateTranscript"
    | "restartStuck"
    | "restartStuckWorld"
    | "restartStoppedWork"
    | "stopRecording";
  formAction: string;
  // Hidden fields the action needs.
  fields: Record<string, string>;
  label: string;
  confirm: string;
  // Not the first thing to try, so not the main button.
  quiet?: boolean;
}

export interface ProblemView {
  key: string;
  // "on-hold": Libby is holding the session until the AI settings are fixed.
  // It clears itself once they are, so it is never marked handled.
  // "storage-hold": Libby is holding it for one object the storage doesn't give
  // or take, though it answers otherwise. It clears itself too.
  // "world": the session's world update gave up (listFailedWorldUpdates).
  // "world-stuck": its world update is pending with no job left to wake it
  // (listStuckWorldUpdates). Restarting it is the fix, so it is never marked
  // handled.
  // "unused": the Discord bot keeps clips it couldn't use (listUnusedClips).
  // "undeleted": the Discord bot can't delete clips that may be of somebody from
  // outside the session (listUndeletedClips).
  // "links-stopped", "backfill-stopped": the campaign's recap links or recap
  // rewrites gave up (listStoppedWork), at this session. Starting them again
  // is the fix, so they are never marked handled.
  kind:
    | SessionProblem["kind"]
    | "on-hold"
    | "storage-hold"
    | "world"
    | "world-stuck"
    | "unused"
    | "undeleted"
    | "links-stopped"
    | "backfill-stopped";
  // This entry's own label, instead of its kind's.
  label?: string;
  runId: string;
  campaignId: string;
  campaignName: string;
  sessionId: string;
  // What the page names the session by, with sessionTitle in the reader's
  // time zone (an untitled session's name is a date).
  session: SessionName;
  sessionHref: string;
  sessionStartedAt: Date;
  at: Date;
  step: string | null;
  reason: string;
  error: string | null;
  retry: ProblemRetry | null;
  // A failed world update that requestWorldUpdateRetry can put back in its
  // campaign's world chain (retry "available"): "Run again" after the fix.
  worldRetry: boolean;
  // What to change before running a real failure again.
  fix: FailureFix | null;
  // Where an "unused" or "undeleted" entry's clips are, on the bot's computer.
  folder?: string;
  // How long the audio a retry needs is there, or that it is gone, while there
  // is a limit on audio.
  audio?: string | null;
  // What the names of an "undeleted" entry's files start with, to end its fix with.
  clipIds?: string[];
  // A hold's "Fix in AI providers" link: the hold clears itself once the
  // setting is fixed, so it has no other action.
  fixHref: string | null;
  handledAt: Date | null;
  handledBy: string | null;
  // A world-stuck entry an admin can mark handled instead of restarting: a
  // chain stopped at a session from before session notes, whose only fix
  // (rewriting old recaps) a dormant campaign may not want.
  markable?: boolean;
}

const STEP_LABELS: Record<NonNullable<SessionProblem["step"]>, string> = {
  recording: "Recording",
  detecting: "Finding who is speaking",
  closing: "Closing the recording",
  transcribing: "Transcribing",
  aggregating: "Assembling the transcript",
  summarizing: "Writing the session notes",
  recapping: "Writing the recap",
  titling: "Choosing a title",
  done: "Finished",
  failed: "Failed",
};

const RUN_KIND_LABELS: Record<SessionProblem["runKind"], string> = {
  recording: "Processing the recording",
  retranscription: "Transcribing again",
  inference: "Rewriting the recap",
};

export function stepLabel(problem: Pick<SessionProblem, "step" | "runKind">): string {
  // Failures from before the step was kept still say which kind of run it was.
  return problem.step ? STEP_LABELS[problem.step] : RUN_KIND_LABELS[problem.runKind];
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

export function formatDuration(totalSeconds: number): string {
  const minutes = Math.round(totalSeconds / 60);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return plural(minutes, "minute", "minutes");
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : plural(hours, "hour", "hours");
}

// "about 4 minutes", or "under a minute in all".
function gapsLength(seconds: number): string {
  const length = formatDuration(seconds);
  return /^\d/.test(length) ? `about ${length}` : `${length} in all`;
}

function sinceLabel(at: Date, now: Date): string {
  return formatDuration((now.getTime() - at.getTime()) / 1000);
}

function namesReason(leftOut: number): string {
  if (leftOut === 0) {
    return "The names in Who's who changed since Libby wrote this recap, and she couldn't finish rewriting it.";
  }
  const [who, said] =
    leftOut === 1
      ? ["A voice was", "what that person said"]
      : ["Some voices were", "what those people said"];
  return `${who} left out in Who's who after Libby wrote this recap, so it may still contain ${said}. She couldn't finish rewriting it.`;
}

const RUNNING_AGAIN =
  " Libby is already set to run it again. It can take a while if other recordings are ahead of it.";

const PARTS = new Intl.ListFormat("en-GB", { type: "conjunction" });

// Why Libby has no text of the failed clips, when one reason holds for all.
function clipsMissedFor({ failedClips, lateClips, clipFailures }: SessionProblem): string {
  const tried = failedClips - lateClips;
  const { notFoundClips, expiredClips } = clipFailures;
  if (expiredClips > 0 && expiredClips === tried) return "whose audio Libby no longer has";
  if (notFoundClips > 0 && notFoundClips === tried) return "whose audio Libby couldn't find";
  return "Libby couldn't transcribe";
}

// Nothing while storage has said that some of it isn't there: then a date would
// promise too much, and the reason and the fix say what is wrong.
function audioLine(problem: SessionProblem, failure: SessionFailureReason | null): string | null {
  const { audioKept, failedClips, clipFailures } = problem;
  const { expiredClips, notFoundClips, goneTracks } = clipFailures;
  if (problem.kind !== "failed" && problem.kind !== "partial") return null;
  const allExpired = isSessionExpired(problem.error) && problem.lateClips === 0;
  if (allExpired || (expiredClips > 0 && expiredClips === failedClips)) {
    return "Audio gone";
  }
  if (!audioKept?.until || failure?.recoverable === false) return null;
  if (notFoundClips > 0 || goneTracks.length > 0) return null;
  if (problem.error === ROOM_RECORDING_GONE) return null;
  const until = keptUntil(audioKept.until, "short");
  return audioKept.passed ? `Audio may be gone since ${until}` : `All audio kept until ${until}`;
}

function problemReason(
  problem: SessionProblem,
  failure: SessionFailureReason | null,
  now: Date,
): string {
  switch (problem.kind) {
    case "failed":
      return failure?.reason ?? "";
    case "partial": {
      const { lost, unread, breaking, failed, transcribed, seconds } = problem.gaps;
      const gaps = lost + unread + breaking + failed + transcribed;
      const gone = goneTracksNote(problem.clipFailures.goneTracks, problem);
      if (gone && gaps === 0) return gone + (problem.running === "working" ? RUNNING_AGAIN : "");
      const missing = seconds > 0 ? `, ${gapsLength(seconds)}` : "";
      const late = Math.min(failed, problem.lateClips);
      const parts = [
        lost > 0 && `${plural(lost, "clip", "clips")} not saved`,
        unread > 0 && `${plural(unread, "recording", "recordings")} she couldn't read`,
        breaking > 0 &&
          `${plural(breaking, "recording", "recordings")} she couldn't prepare for transcribing`,
        late > 0 && `${plural(late, "clip", "clips")} saved too late for the transcript`,
        failed > late && `${plural(failed - late, "clip", "clips")} ${clipsMissedFor(problem)}`,
        transcribed > 0 && `${plural(transcribed, "clip", "clips")} not in the transcript yet`,
      ].filter((part) => part !== false);
      return `Libby finished this session with ${plural(gaps, "gap", "gaps")} in the transcript${missing}: ${PARTS.format(parts)}.${gone ? ` ${gone}` : ""}${problem.running === "working" ? RUNNING_AGAIN : ""}`;
    }
    case "stuck":
      // Listed only once no clip and no bot heartbeat has arrived for a
      // while; `at` is the last of them.
      if (problem.step === "recording") {
        return `Libby hasn't heard from this recording for ${sinceLabel(problem.at, now)}: no new clip and no heartbeat from the Discord bot. The bot may have crashed or lost it. Libby lists a recording here after ${recordingStallMs() / 60_000} minutes without a new clip or a heartbeat.`;
      }
      if (problem.step === "closing") {
        return `Libby has been closing this session for ${sinceLabel(problem.at, now)}. The Discord bot may have lost it. Libby lists a session here if it's still closing ${STUCK_RECORDING_MS / HOUR_MS} hours after it started.`;
      }
      // Listed only once no speaker-detection job is left alive: a long
      // recording that is still being read is not stuck.
      if (problem.step === "detecting") {
        return `Libby hasn't made progress finding who is speaking in this recording for ${sinceLabel(problem.at, now)}, and no job is working on it now. The worker may have stopped or lost its job. ${stuckRule("session")}`;
      }
      if (problem.waitingClips > 0) {
        return `Libby has been waiting ${sinceLabel(problem.at, now)} for ${plural(problem.waitingClips, "clip of this session that isn't", "clips of this session that aren't")} saved yet.`;
      }
      return (
        `Libby hasn't made progress on this session for ${sinceLabel(problem.at, now)}. The worker may have stopped or lost its job.` +
        // Tracks that wait to be cut are listed by another rule (runJobAliveSql).
        (problem.unsplitTracks > 0 ? "" : ` ${stuckRule("session")}`)
      );
    case "names":
      return [
        problem.notesLost
          ? "Libby removed this session's notes when every voice was left out in Who's who. A voice is back in the game now, but she couldn't finish writing new ones."
          : problem.noRecap
            ? "This session has no recap: Libby couldn't finish writing one with the names in Who's who."
            : namesReason(problem.leftOut),
        failure?.reason,
        problem.worldOpen &&
          (problem.notesLost
            ? "Without the notes she can't add this session to the world, and once a later session is in the world it's too late."
            : `Libby won't add this session to the world until its recap is ${problem.noRecap ? "written" : "rewritten"}. Run it again before a later session is in the world, or this one stays out for good.`),
      ]
        .filter(Boolean)
        .join(" ");
  }
}

// A stuck session is still marked as processing, so the session page refuses
// its retries. The failures page has its own: queue a stalled step again, or
// close a recording the bot lost and process what it saved. Both post the
// last progress the page showed, and the server refuses if the run has moved
// since or a job for it is still alive.
function stuckRetry(problem: SessionProblem, title: string): ProblemRetry {
  const fields = { runId: problem.runId, lastProgress: String(problem.at.getTime()) };
  if (problem.step === "recording" || problem.step === "closing") {
    return {
      action: "stopRecording",
      formAction: "?/stopRecording",
      fields,
      label: "Stop and process what was saved",
      confirm: `Stop recording "${title}" and write its transcript and recap from the clips already saved? Clips that never finished saving become gaps. This is refused if the Discord bot has sent a clip or a heartbeat since.`,
    };
  }
  if (problem.waitingClips > 0) {
    // restartStuckRun makes them gaps.
    const one = problem.waitingClips === 1;
    return {
      action: "restartStuck",
      formAction: "?/restartStuck",
      fields,
      label: one ? "Go on without it" : "Go on without them",
      confirm: one
        ? `Go on with "${title}" without the clip that isn't saved? It becomes a gap in the transcript. If it turns up later, you can still transcribe it.`
        : `Go on with "${title}" without the clips that aren't saved? They become gaps in the transcript. If they turn up later, you can still transcribe them.`,
      quiet: true,
    };
  }
  return {
    action: "restartStuck",
    formAction: "?/restartStuck",
    fields,
    label: "Restart this step",
    confirm:
      problem.step === "detecting"
        ? `Find who is speaking in "${title}" again? Libby reads the whole recording again from the start. This is refused if a job for it is still queued or running.`
        : `Queue "${title}" again from ${stepLabel(problem).toLowerCase()}? This is refused if a job for it is still queued or running.`,
  };
}

// Same choice as the session page's failure panel: finish without clips
// whose audio was lost when that is all that's wrong, else one "Run again"
// that transcribes the failed clips again, reruns from the transcript, or
// transcribes everything again. A stuck run has its own actions, and lost
// audio alone in a finished session has nothing to run.
function problemRetry(
  problem: SessionProblem,
  failure: SessionFailureReason | null,
  title: string,
): ProblemRetry | null {
  if (problem.kind === "stuck") return stuckRetry(problem, title);
  const sessionAction = (action: ProblemRetry["action"]) => ({
    action,
    formAction: `/campaigns/${problem.campaignId}/sessions/${problem.sessionId}?/${action}`,
    fields: {},
  });
  const session = `"${title}"`;
  // Its gaps stay listed until a run has published them.
  if (problem.kind === "partial" && problem.running) return null;
  // Running it again can't fix this failure, whatever clips it left.
  if (failure && !failure.recoverable) return null;
  // Names need no transcription, so clips that can never have one don't stop them.
  if (problem.kind === "names") {
    return {
      ...sessionAction("regenerate"),
      label: "Run again",
      confirm: problem.notesLost
        ? `Write new notes for ${session}, and rewrite its recap and title?`
        : problem.noRecap
          ? `Write the recap and title of ${session} with the names in Who's who?`
          : problem.leftOut > 0
            ? `Rewrite the recap and title of ${session} without the voices left out in Who's who?`
            : `Rewrite the recap and title of ${session} with the names in Who's who?`,
    };
  }
  // Some players' tracks were never cut into clips. This also transcribes the
  // failed clips again.
  if (problem.unsplitTracks > 0) {
    const { clipFailures, unpublishedText } = problem;
    const otherwise = ifNoneWorks(problem.sessionStatus === "done", clipFailures, unpublishedText);
    const silentAgain =
      problem.kind === "failed" && problem.transcribedClips === 0 ? problem.silentClips : 0;
    return {
      ...sessionAction("retryFailedTranscriptions"),
      label: "Run again",
      confirm: `Run ${session} again? ${unsplitTracksConfirm(problem.unsplitTracks, clipFailures, otherwise, problem.hasRecap, silentAgain)}`,
    };
  }
  if (problem.failedClips > 0) {
    const clips = plural(problem.failedClips, "failed clip", "failed clips");
    return {
      ...sessionAction("retryFailedTranscriptions"),
      label: "Run again",
      confirm: `Re-transcribe ${clips} in ${session} and rewrite its recap and title?`,
    };
  }
  if (problem.kind === "partial" && problem.gaps.transcribed > 0) {
    return {
      ...sessionAction("retryFailedTranscriptions"),
      label: "Run again",
      confirm: `Add the newly transcribed ${problem.gaps.transcribed === 1 ? "clip" : "clips"} to the transcript of ${session}, and write its recap and title again?`,
    };
  }
  if (problem.kind === "partial" || !failure?.recoverable) return null;
  if (
    problem.lostClips > problem.unreadRecordings &&
    problem.transcribedClips > 0 &&
    !problem.hasTranscript
  ) {
    return {
      ...sessionAction("retryFailedTranscriptions"),
      label: "Finish without lost clips",
      confirm: `Some clips of ${session} aren't saved. Write its recap and title without them?`,
    };
  }
  // Nobody was heard in what is saved, and more is missing, so there is nothing
  // to write from: Libby can only listen again.
  if (
    failure.listenAgain ||
    (problem.lostClips > 0 && problem.silentClips > 0 && problem.transcribedClips === 0)
  ) {
    return {
      ...sessionAction("regenerateTranscript"),
      label: failure.listenAgain ? "Regenerate transcript" : "Run again",
      confirm:
        failure.listenAgain?.question ??
        `Re-transcribe every saved clip of ${session} and rewrite its recap and title?`,
    };
  }
  if (problem.hasTranscript) {
    return {
      ...sessionAction("regenerate"),
      label: "Run again",
      confirm: `Rewrite the recap and title of ${session} from its transcript?`,
    };
  }
  // It failed after transcribing, so nothing needs transcribing again.
  if (problem.transcribedClips + problem.silentClips > 0) {
    return {
      ...sessionAction("retryFailedTranscriptions"),
      label: "Run again",
      confirm: `Libby has already transcribed ${session}. Write its recap and title from that?`,
    };
  }
  if (problem.withoutVoices) {
    return {
      ...sessionAction("regenerateTranscript"),
      label: "Run again",
      confirm: `Run ${session} again? Libby starts over: she listens to the whole recording, tells the voices apart and then transcribes it.`,
    };
  }
  return {
    ...sessionAction("regenerateTranscript"),
    label: "Run again",
    confirm: `Re-transcribe every saved clip of ${session} and rewrite its recap and title?`,
  };
}

const UNWRITTEN_FIX: FailureFix = {
  text: "Libby has now transcribed what was missing, but couldn't finish the new transcript and recap. Run it again to add the missing part.",
  href: null,
  label: null,
};

// A failed session's fix, or for gaps Libby couldn't transcribe, what to check
// before running the failed clips again, or that unsaved ones are still tried.
// Of the stuck runs only one that waits for unsaved clips has one.
function problemFix(problem: SessionProblem, failure: SessionFailureReason | null) {
  if (failure) return failure.fix;
  if (problem.kind === "stuck" && problem.waitingClips > 0)
    return waitingClipsFix(problem.waitingClips);
  if (problem.kind !== "partial" || problem.running) return null;
  const { breakingTracks, lostClips } = problem.clipFailures;
  const fixes = [
    missingAudioFix(problem),
    problem.gaps.unread > 0 && unreadRecordingsFix(problem.gaps.unread),
    breakingTracks.length > 0 && breakingTracksFix(breakingTracks, problem),
  ].filter((fix) => fix !== null && fix !== false);
  const [first, ...rest] = fixes;
  if (first) return rest.reduce(bothFixes, first);
  return lostClips > problem.goneClips ? UNSAVED_CLIPS_FIX : null;
}

// For what another run may still get: clips something tried to transcribe, and
// tracks storage didn't have.
function missingAudioFix(problem: SessionProblem): FailureFix | null {
  const { audioBucket, audioKept } = problem;
  const { goneTracks, notFoundClips, expiredClips } = problem.clipFailures;
  const tried = problem.failedClips - problem.lateClips;
  if (tried === 0) {
    const unwritten = problem.gaps.transcribed > 0 ? UNWRITTEN_FIX : null;
    return goneTracks.length > 0 ? audioNotFoundFix(null, audioKept) : unwritten;
  }
  if (notFoundClips < tried) {
    const fix = clipFailureFix({ ...problem.clipFailures, audioKept });
    return alsoFindTracks(fix, goneTracks, audioKept);
  }
  const { days } = audioLimit();
  if (expiredClips === 0 || days === null) return audioNotFoundFix(audioBucket, audioKept);
  if (expiredClips === tried) return audioExpiredFix(days);
  return missingClipsFixes(audioBucket, { ...problem.clipFailures, audioKept }).reduce(bothFixes);
}

function clipCounts(problem: SessionProblem): FailedSessionClips {
  return {
    retryable: problem.failedClips,
    late: problem.lateClips,
    transcribed: problem.transcribedClips,
    silent: problem.silentClips,
    unsplit: problem.unsplitTracks,
    unsaved: problem.lostClips,
    gone: problem.goneClips,
    empty: problem.emptyClips,
    unread: problem.unreadRecordings,
    read: problem.readAudio,
    start: problem.lateClipStart,
  };
}

// The newest run of a session listed for its names can be a later
// re-transcription. Why that failed says nothing about the names, and Run
// again transcribes nothing.
const TRANSCRIPTION_STEPS: SessionProblem["step"][] = ["recording", "detecting", "transcribing"];

export function toProblemView(problem: SessionProblem, now: Date): ProblemView {
  const unrelated =
    problem.kind === "names" &&
    (TRANSCRIPTION_STEPS.includes(problem.step) ||
      // failRunWithoutSpeech says this a step later.
      /No clip could be transcribed/.test(problem.error ?? ""));
  const session = {
    title: problem.sessionTitle,
    number: problem.sessionNumber,
    startedAt: problem.sessionStartedAt,
  };
  // Confirm messages are written here, so they date an untitled session in
  // the server's zone; the page's own heading uses the reader's.
  const title = sessionTitle(session);
  const failure =
    problem.kind === "failed" || (problem.kind === "names" && problem.error && !unrelated)
      ? describeSessionFailure(problem.error, {
          ...problem.clipFailures,
          hasTranscript: problem.hasTranscript,
          hasRecap: problem.hasRecap,
          audioKept: problem.audioKept,
          // A finished session's names don't depend on its clips.
          clips: problem.kind === "failed" ? clipCounts(problem) : undefined,
        })
      : null;
  return {
    key: `${problem.kind}:${problem.runId}`,
    kind: problem.kind,
    ...(problem.notesLost ? { label: "Session notes missing" } : {}),
    ...(problem.noRecap ? { label: "Recap missing" } : {}),
    ...(problem.kind === "names" && problem.leftOut > 0
      ? { label: "Left-out voice in recap" }
      : {}),
    runId: problem.runId,
    campaignId: problem.campaignId,
    campaignName: problem.campaignName,
    sessionId: problem.sessionId,
    session,
    sessionHref: `/campaigns/${problem.campaignId}/sessions/${problem.sessionId}`,
    sessionStartedAt: problem.sessionStartedAt,
    at: problem.at,
    step: unrelated ? null : problem.kind === "partial" ? "Transcribing" : stepLabel(problem),
    reason: problemReason(problem, failure, now),
    error: unrelated ? null : problem.error,
    retry: problemRetry(problem, failure, title),
    worldRetry: false,
    fix: problemFix(problem, failure),
    audio: audioLine(problem, failure),
    fixHref: null,
    handledAt: problem.handledAt,
    handledBy: problem.handledBy,
  };
}

const WAIT_STEPS: Record<Exclude<AiSettingsWait["reason"], "storage_unreachable">, string> = {
  transcription_no_model: "Transcribing",
  transcription_unsupported: "Transcribing",
  transcription_refused: "Transcribing",
  transcription_unreachable: "Transcribing",
  transcription_busy: "Transcribing",
  recaps_no_model: "Writing the recap",
  recaps_unreachable: "Writing the recap",
  recaps_busy: "Writing the recap",
  diarization_no_model: "Finding who is speaking",
  diarization_unsupported: "Finding who is speaking",
  diarization_refused: "Finding who is speaking",
  diarization_unreachable: "Finding who is speaking",
  diarization_busy: "Finding who is speaking",
};

function waitStep(wait: AiSettingsWait): string {
  if (wait.stage === "world") return "Updating the world";
  // Any step may need the storage.
  if (wait.reason === "storage_unreachable") return STEP_LABELS[wait.step ?? wait.sessionStatus];
  return WAIT_STEPS[wait.reason];
}

// A session Libby is holding for the AI settings. The reason is the session
// page's own On hold notice; every settings hold is fixed in AI providers.
export function toHoldView(wait: AiSettingsWait, now: Date): ProblemView {
  const world = wait.stage === "world";
  return {
    key: `on-hold:${wait.stage}:${wait.sessionId}`,
    kind: "on-hold",
    runId: "",
    campaignId: wait.campaignId,
    campaignName: wait.campaignName,
    sessionId: wait.sessionId,
    session: {
      title: wait.sessionTitle,
      number: wait.sessionNumber,
      startedAt: wait.sessionStartedAt,
    },
    sessionHref: `/campaigns/${wait.campaignId}/sessions/${wait.sessionId}`,
    sessionStartedAt: wait.sessionStartedAt,
    at: wait.since ?? now,
    step: waitStep(wait),
    reason: sessionWaitNotice(wait.reason, world ? "done" : wait.sessionStatus),
    error: wait.detail,
    retry: null,
    worldRetry: false,
    fix: null,
    fixHref: "/admin/ai",
    handledAt: null,
    handledBy: null,
  };
}

// A session held for one object (its name starts the raw error), while the
// storage answers otherwise. `maxHold` is how long a hold may last (maxHoldText).
function toStorageHoldView(wait: AiSettingsWait, now: Date, maxHold: string): ProblemView {
  return {
    ...toHoldView(wait, now),
    key: `storage-hold:${wait.stage}:${wait.sessionId}`,
    kind: "storage-hold",
    reason: `The object storage keeps failing on one of this session's files, though it answers otherwise. The raw error names the file; check the storage's own logs for it. Libby will keep trying for ${maxHold}. After that the session fails and can be run again. Only if a single clip is the one file still failing does she leave it out and finish without it.`,
    fixHref: null,
  };
}

function worldUpdateReason(update: FailedWorldUpdate, handled: boolean): string {
  const gaveUp = `Libby gave up adding this session to the world after ${plural(update.attempts, "attempt", "attempts")}.`;
  switch (update.retry) {
    case "available":
      return `${gaveUp} ${describeSessionFailure(update.error).reason} Nothing later has been added to the world since, so running it again once that's fixed puts it back in line.`;
    case "later-sessions":
      return `${gaveUp} ${worldPassedMessage(update.kept)}${handled ? "" : " Mark this handled once you've seen it."}`;
    case "session-unfinished":
      // A regeneration that publishes requeues the update itself
      // (requeueWorldUpdate in completeProcessingRun), under the same
      // rule as a retry.
      return `${gaveUp} The session isn't finished: Libby is regenerating it, or it failed. A regeneration that finishes puts the world update back in line by itself, unless a later session has been added to the world by then.`;
  }
}

// A session whose world update gave up. It is a problem of its own, apart
// from the session's runs, so it is listed even when the session is also
// listed as failed or stuck. Marked handled per failure (handledWorldUpdates):
// a retry that fails again opens it again.
export function toWorldUpdateView(
  update: FailedWorldUpdate,
  handled: HandledWorldUpdate | undefined,
): ProblemView {
  return {
    key: `world:${update.sessionId}`,
    kind: "world",
    runId: "",
    campaignId: update.campaignId,
    campaignName: update.campaignName,
    sessionId: update.sessionId,
    session: { title: update.sessionTitle, startedAt: update.sessionStartedAt },
    sessionHref: `/campaigns/${update.campaignId}/sessions/${update.sessionId}`,
    sessionStartedAt: update.sessionStartedAt,
    at: update.failedAt,
    step: "Updating the world",
    reason: worldUpdateReason(update, handled !== undefined),
    error: update.error,
    retry: null,
    worldRetry: update.retry === "available",
    // Its retries are used up: the same causes as a failed run, and the
    // same fixes.
    fix: update.retry === "available" ? describeSessionFailure(update.error).fix : null,
    fixHref: null,
    handledAt: handled?.handledAt ?? null,
    handledBy: handled?.handledBy ?? null,
  };
}

// A campaign's world chain that stopped with no world job left to wake it,
// listed by the session it stopped at: one whose world update is pending,
// held or retrying ("pending"), one it never started ("not-started"), or one
// from before session notes whose recap must be rewritten first
// ("needs-recap", restarted by the campaign's recap backfill). The failures page restarts the chain there
// (restartStuckWorldUpdate), refused if it moved since the page loaded, a
// world job is alive, or the world's ordering rules say no.
export function toStuckWorldUpdateView(update: StuckWorldUpdate, now: Date): ProblemView {
  const session = {
    title: update.sessionTitle,
    number: update.sessionNumber,
    startedAt: update.sessionStartedAt,
  };
  const title = sessionTitle(session);
  const waiting = `Later sessions of ${update.campaignName} wait behind it.`;
  const stuck = STUCK_WORLD_TEXT[update.stage];
  return {
    key: `world-stuck:${update.sessionId}`,
    kind: "world-stuck",
    runId: "",
    campaignId: update.campaignId,
    campaignName: update.campaignName,
    sessionId: update.sessionId,
    session,
    sessionHref: `/campaigns/${update.campaignId}/sessions/${update.sessionId}`,
    sessionStartedAt: update.sessionStartedAt,
    at: update.at,
    step: "Updating the world",
    reason: `${stuck.reason(sinceLabel(update.at, now))} ${stuckRule("world update")} ${waiting}`,
    error: update.error,
    retry: {
      action: "restartStuckWorld",
      formAction: "?/restartStuckWorld",
      fields: { sessionId: update.sessionId, lastProgress: String(update.at.getTime()) },
      label: stuck.label,
      confirm: stuck.confirm(title, update.campaignName),
    },
    worldRetry: false,
    fix: null,
    fixHref: null,
    handledAt: update.handledAt,
    handledBy: update.handledBy,
    markable: update.stage === "needs-recap",
  };
}

function unusedClipsReason({ clips, noTranscript }: UnusedClipsProblem): string {
  const one = clips === 1;
  const why = one
    ? "Libby couldn't use 1 clip from this session. She couldn't be sure it belongs here, or couldn't add it."
    : `Libby couldn't use ${clips} clips from this session. She couldn't be sure they belong here, or couldn't add them.`;
  if (noTranscript) return `${why} There is no transcript and no recap.`;
  return `${why} What was said in ${one ? "it" : "them"} isn't in the transcript.`;
}

const UNUSED_CLIP_FIX =
  "Libby can't add it to the session any more, and running it again won't include it. The file is on the computer her Discord bot runs on, in the folder below. If the bot runs in Docker, the folder is inside its container. It may hold the voice of someone who wasn't part of the session, so listen only if you need to, and delete it when you're done. This entry goes away once the folder is empty.";
const UNUSED_CLIPS_FIX =
  "Libby can't add them to the session any more, and running it again won't include them. The files are on the computer her Discord bot runs on, in the folder below. If the bot runs in Docker, the folder is inside its container. They may hold the voice of someone who wasn't part of the session, so listen only if you need to, and delete them when you're done. This entry goes away once the folder is empty.";

// Clips the Discord bot couldn't put in their session, listed apart from
// whatever else is wrong with it. Nothing on the page acts on them: they are
// only on the bot's disk, and may be of someone who wasn't part of the session.
export function toUnusedClipsView(unused: UnusedClipsProblem): ProblemView {
  return {
    key: `unused:${unused.sessionId}`,
    kind: "unused",
    runId: "",
    campaignId: unused.campaignId,
    campaignName: unused.campaignName,
    sessionId: unused.sessionId,
    session: {
      title: unused.sessionTitle,
      number: unused.sessionNumber,
      startedAt: unused.sessionStartedAt,
    },
    sessionHref: `/campaigns/${unused.campaignId}/sessions/${unused.sessionId}`,
    sessionStartedAt: unused.sessionStartedAt,
    at: unused.foundAt,
    step: null,
    reason: unusedClipsReason(unused),
    error: null,
    retry: null,
    worldRetry: false,
    fix: { text: unused.clips === 1 ? UNUSED_CLIP_FIX : UNUSED_CLIPS_FIX, href: null, label: null },
    folder: `${unused.sessionDir}/unusable`,
    fixHref: null,
    handledAt: unused.handledAt,
    handledBy: unused.handledBy,
  };
}

// Clips the Discord bot can't delete, of people who may not have been part of the
// session. Their ids are listed, as other people's clips may lie beside them.
export function toUndeletedClipsView(undeleted: UndeletedClipsProblem): ProblemView {
  const { segmentIds } = undeleted;
  const one = segmentIds.length === 1;
  return {
    key: `undeleted:${undeleted.sessionId}`,
    kind: "undeleted",
    ...(one ? {} : { label: "Clips not deleted" }),
    runId: "",
    campaignId: undeleted.campaignId,
    campaignName: undeleted.campaignName,
    sessionId: undeleted.sessionId,
    session: {
      title: undeleted.sessionTitle,
      number: undeleted.sessionNumber,
      startedAt: undeleted.sessionStartedAt,
    },
    sessionHref: `/campaigns/${undeleted.campaignId}/sessions/${undeleted.sessionId}`,
    sessionStartedAt: undeleted.sessionStartedAt,
    at: undeleted.since,
    step: null,
    reason: one
      ? "Libby can't delete 1 clip from this session. It may hold the voice of someone who wasn't part of the session, so she left it out, but the file is still on her disk."
      : `Libby can't delete ${segmentIds.length} clips from this session. They may hold the voice of someone who wasn't part of the session, so she left them out, but the files are still on her disk.`,
    error: null,
    retry: null,
    worldRetry: false,
    fix: {
      text: "Check that the disk on the computer Libby's Discord bot runs on isn't damaged or read-only, and that the bot is allowed to delete files in the folder below. If the bot runs in Docker, the folder is inside its container.",
      href: null,
      label: null,
      also: one
        ? "Libby keeps trying, and this entry goes away once the file is gone. If it still won't go, delete the file yourself. Its name starts with:"
        : "Libby keeps trying, and this entry goes away once the files are gone. If they still won't go, delete the files yourself. Their names start with:",
    },
    folder: undeleted.sessionDir,
    clipIds: segmentIds,
    fixHref: null,
    handledAt: undeleted.handledAt,
    handledBy: undeleted.handledBy,
  };
}

const rewriteConfirm = (campaign: string) =>
  `Have Libby rewrite ${campaign}'s older recaps, oldest first, so those sessions can join the world? Every session from before session notes gets a new recap in place of its old one.`;

// Work for a whole campaign whose job used up its attempts, listed by the
// oldest session it hadn't got to.
export function toStoppedWorkView(stopped: StoppedCampaignWork): ProblemView {
  const { campaignId, campaignName, work } = stopped;
  const text =
    work === "links"
      ? {
          step: "Linking the recap",
          reason: `Libby kept failing to link ${campaignName}'s recaps to its world pages, so she stopped. The recaps themselves are safe.`,
          label: "Restart this step",
          confirm: `Have Libby link ${campaignName}'s recaps to its world pages again?`,
        }
      : {
          step: "Rewriting old recaps",
          reason: `Libby kept failing to rewrite ${campaignName}'s older recaps, so she stopped. The sessions she hadn't reached still have their old recaps${
            stopped.worldWaits ? ", and can't join the world until those are rewritten" : ""
          }.`,
          label: "Rewrite old recaps",
          confirm: rewriteConfirm(campaignName),
        };
  return {
    key: `${work}-stopped:${campaignId}`,
    kind: `${work}-stopped`,
    runId: "",
    campaignId,
    campaignName,
    sessionId: stopped.sessionId,
    session: {
      title: stopped.sessionTitle,
      number: stopped.sessionNumber,
      startedAt: stopped.sessionStartedAt,
    },
    sessionHref: `/campaigns/${campaignId}/sessions/${stopped.sessionId}`,
    sessionStartedAt: stopped.sessionStartedAt,
    at: stopped.at,
    step: text.step,
    reason: text.reason,
    error: stopped.error,
    retry: {
      action: "restartStoppedWork",
      formAction: "?/restartStoppedWork",
      fields: { campaignId, work },
      label: text.label,
      confirm: text.confirm,
    },
    worldRetry: false,
    fix: null,
    fixHref: null,
    handledAt: null,
    handledBy: null,
  };
}

const STUCK_WORLD_TEXT: Record<
  StuckWorldUpdate["stage"],
  {
    reason: (since: string) => string;
    label: string;
    confirm: (title: string, campaign: string) => string;
  }
> = {
  pending: {
    reason: (since) =>
      `Libby hasn't made progress adding this session to the world for ${since}, and no job is working on it now. The worker may have stopped or lost its job.`,
    label: "Restart this step",
    confirm: (title, campaign) =>
      `Pick up adding "${title}" to ${campaign}'s world again? This is refused if a world job for the campaign is still queued or running.`,
  },
  "not-started": {
    reason: (since) =>
      `Libby should have started adding this session to the world ${since} ago, but no job is working on it. The worker may have stopped or lost its job before it began.`,
    label: "Restart this step",
    confirm: (title, campaign) =>
      `Start adding "${title}" to ${campaign}'s world? This is refused if a world job for the campaign is still queued or running.`,
  },
  "needs-recap": {
    reason: (since) =>
      `This session is from before session notes, so Libby has to rewrite its recap before adding it to the world. Nothing has been rewriting it for ${since}.`,
    label: "Rewrite old recaps",
    confirm: (_title, campaign) => rewriteConfirm(campaign),
  },
};

// Sessions already listed as failed or stuck (a run, or a world update).
// Their holds are left out, so no session is listed twice (a failed session
// can still have a held world update).
export function listedSessions(
  problems: SessionProblem[],
  stuckWorldUpdates: StuckWorldUpdate[] = [],
): Set<string> {
  return new Set([
    ...problems
      .filter((problem) => problem.kind === "failed" || problem.kind === "stuck")
      .map((problem) => problem.sessionId),
    ...stuckWorldUpdates.map((update) => update.sessionId),
  ]);
}

// The holds of one cause, one per session (its run's hold before its world
// update's), leaving out sessions already listed.
function heldSessions(
  waits: AiSettingsWait[],
  cause: AiSettingsWait["cause"],
  listed: Set<string>,
): AiSettingsWait[] {
  const held = new Map<string, AiSettingsWait>();
  for (const wait of waits) {
    if (wait.cause !== cause || listed.has(wait.sessionId)) continue;
    const current = held.get(wait.sessionId);
    if (!current || (current.stage === "world" && wait.stage === "run")) {
      held.set(wait.sessionId, wait);
    }
  }
  return [...held.values()];
}

// Every problem, failed or stuck world update, settings hold and session with
// unused or undeleted clips for the failures page,
// newest first. A session held once per stage is listed once, and not at all
// when it is listed as failed or stuck. Holds for an outage are listed under the outage
// instead (toOutageViews).
export function toFailureViews(
  problems: SessionProblem[],
  waits: AiSettingsWait[],
  now: Date,
  worldUpdates: {
    failed: FailedWorldUpdate[];
    handled: HandledWorldUpdate[];
    stuck?: StuckWorldUpdate[];
  },
  maxHold: string,
  unused: UnusedClipsProblem[] = [],
  stoppedWork: StoppedCampaignWork[] = [],
  undeleted: UndeletedClipsProblem[] = [],
): ProblemView[] {
  const handled = new Map(worldUpdates.handled.map((entry) => [entry.sessionId, entry]));
  const stuck = worldUpdates.stuck ?? [];
  const listed = listedSessions(problems, stuck);
  return [
    ...problems.map((problem) => toProblemView(problem, now)),
    ...worldUpdates.failed.map((update) =>
      toWorldUpdateView(update, handled.get(update.sessionId)),
    ),
    ...stuck.map((update) => toStuckWorldUpdateView(update, now)),
    ...unused.map(toUnusedClipsView),
    ...undeleted.map(toUndeletedClipsView),
    ...stoppedWork.map(toStoppedWorkView),
    ...heldSessions(waits, "settings", listed).map((wait) => toHoldView(wait, now)),
    ...heldSessions(waits, "storage-object", listed).map((wait) =>
      toStorageHoldView(wait, now, maxHold),
    ),
  ].toSorted((a, b) => b.at.getTime() - a.at.getTime());
}

// A provider Libby can't reach, as the admin AI page describes it
// (describeAiOutages: when it went down, the next check and the work it
// holds per job). Nothing in the AI settings fixes it, so it has no "Fix in AI
// providers" link, and it clears itself: the worker probes the provider
// (checkAiService in worker/src/outage.ts) and held work resumes once a probe
// gets an answer.
export interface OutageView extends AiOutageView {
  key: string;
  reason: string;
}

// A session held until a provider answers again.
export interface OutageHoldView {
  key: string;
  campaignName: string;
  session: SessionName;
  sessionHref: string;
  step: string;
  since: Date;
}

// A provider too busy to take more requests (429), as describeAiBusy gives
// it. Nothing in the AI settings fixes it either, and it clears itself: held
// work wakes at its own turn (releaseFor in worker/src/busy.ts), checkBusy
// lets one request through once the hold runs out, and any answer but
// another 429 ends the busy period (busyAnswered).
export interface BusyView extends AiBusyView {
  key: string;
  reason: string;
}

// A provider too slow to answer, as describeAiSlow gives it. It clears
// itself too: a request answered in time ends the hold, and after a few
// holds in a row a timeout spends one of the work's attempts again, so it
// ends as an ordinary retry or failure. Nothing on the page acts on it.
export interface SlowView extends AiSlowView {
  key: string;
  reason: string;
}

export interface OutagesView {
  outages: OutageView[];
  // Sessions held for an outage.
  held: OutageHoldView[];
  busy: BusyView[];
  // Sessions held for a busy provider.
  busyHeld: OutageHoldView[];
  slow: SlowView[];
  // Sessions held for a slow provider.
  slowHeld: OutageHoldView[];
}

export const NO_OUTAGES: OutagesView = {
  outages: [],
  held: [],
  busy: [],
  busyHeld: [],
  slow: [],
  slowHeld: [],
};

function toHeldViews(
  waits: AiSettingsWait[],
  cause: "outage" | "busy" | "slow" | "storage",
  listed: Set<string>,
  now: Date,
): OutageHoldView[] {
  return heldSessions(waits, cause, listed)
    .map((wait) => ({
      key: `${cause}-hold:${wait.stage}:${wait.sessionId}`,
      campaignName: wait.campaignName,
      session: {
        title: wait.sessionTitle,
        number: wait.sessionNumber,
        startedAt: wait.sessionStartedAt,
      },
      sessionHref: `/campaigns/${wait.campaignId}/sessions/${wait.sessionId}`,
      step: waitStep(wait),
      since: wait.since ?? now,
    }))
    .toSorted((a, b) => a.since.getTime() - b.since.getTime());
}

export function toOutageViews(
  outages: AiOutageView[],
  problems: SessionProblem[],
  waits: AiSettingsWait[],
  now: Date,
  busy: AiBusyView[] = [],
  slow: AiSlowView[] = [],
  stuckWorldUpdates: StuckWorldUpdate[] = [],
): OutagesView {
  const listed = listedSessions(problems, stuckWorldUpdates);
  return {
    outages: outages.map((outage) => ({
      ...outage,
      key: `outage:${outage.providerId}:${outage.job}`,
      reason: `Libby hasn't been able to reach this provider for ${sinceLabel(outage.startedAt, now)}. Libby holds the work that needs it and picks it back up as soon as the provider answers.`,
    })),
    // Each session held for an outage, listed once below them all; the
    // outage itself says how many each of its jobs holds.
    held: toHeldViews(waits, "outage", listed, now),
    busy: busy.map((provider) => ({
      ...provider,
      key: `busy:${provider.providerId}:${provider.job}`,
      reason: `This provider has been too busy to take more of Libby's requests for ${sinceLabel(provider.since, now)}. Libby holds the work that needs it and sends it back one request at a time as soon as the provider has room.`,
    })),
    // Likewise each session held for a busy provider.
    busyHeld: toHeldViews(waits, "busy", listed, now),
    slow: slow.map((provider) => ({
      ...provider,
      key: `slow:${provider.providerId ?? "none"}:${provider.job}`,
      // The hold's start is shared with any earlier wait of the same work
      // (for the settings or a 429), so it says nothing of how long the
      // provider has been slow.
      reason: `This provider is answering too slowly for Libby's requests to finish within their timeout. Libby sends the held work again a minute after each timeout without spending an attempt, a few times in a row; after that a timeout counts as a failed attempt.`,
    })),
    // And each session held for a slow provider.
    slowHeld: toHeldViews(waits, "slow", listed, now),
  };
}

// The object storage while Libby can't reach it: one entry, whichever buckets
// it is and whether it is reading or writing (countOpenSessionProblems counts
// it once too). It clears itself: the worker asks the storage again four times a
// minute, and the work it holds looks again every few minutes.
export interface StorageOutageView {
  since: Date;
  errors: string[];
  held: OutageHoldView[];
  // Held too, but still recording: such a session has no limit yet.
  recording: OutageHoldView[];
  maxHold: string;
}

function isRecording(wait: AiSettingsWait): boolean {
  return wait.stage === "run" && wait.step === "recording";
}

export function toStorageOutageView(
  outages: StorageOutage[],
  problems: SessionProblem[],
  waits: AiSettingsWait[],
  now: Date,
  stuckWorldUpdates: StuckWorldUpdate[],
  maxHold: string,
): StorageOutageView | null {
  if (outages.length === 0) return null;
  const listed = listedSessions(problems, stuckWorldUpdates);
  const recording = waits.filter(isRecording);
  const others = waits.filter((wait) => !isRecording(wait));
  return {
    since: new Date(Math.min(...outages.map((outage) => outage.startedAt.getTime()))),
    errors: outages.map(({ bucket, operation, error }) => `${operation} ${bucket}: ${error}`),
    held: toHeldViews(others, "storage", listed, now),
    recording: toHeldViews(recording, "storage", listed, now),
    maxHold,
  };
}
