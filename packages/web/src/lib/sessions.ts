import type {
  AudioKept,
  KeptResults,
  ProcessingRunKind,
  SessionStatus,
  RecordingDoubt,
  SessionWaitReason,
  WorldUpdateAfterRegeneration,
} from "@rainbot/db";
import { audioKeptNote, audioKeptSummary, keepsFor } from "./audio-kept.ts";
import { formatDate } from "./dates.ts";

// What is safe of sessions the world couldn't take, as the end of a sentence
// about them: only what every one of them has, so nothing for a session
// without a recap or a transcript with lines (nobody spoke, or everyone who
// did is left out in Who's who).
export function safeNote(kept: readonly KeptResults[], subject: "This session's" | "Its"): string {
  const recap = kept.length > 0 && kept.every(({ hasRecap }) => hasRecap);
  const transcript = kept.length > 0 && kept.every(({ hasTranscript }) => hasTranscript);
  if (kept.length > 1) {
    if (!transcript) return "";
    return recap ? " Their recaps and transcripts are safe." : " Their transcripts are safe.";
  }
  if (recap && transcript) return ` ${subject} recap and transcript are safe.`;
  if (transcript) return ` ${subject} transcript is safe.`;
  return recap ? ` ${subject} recap is safe.` : "";
}

// Status words people see. A failed session says plainly that Libby stopped:
// nothing retries it on its own. "closing" is the bot finishing the last clips.
export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  recording: "Recording",
  detecting: "Finding voices",
  closing: "Wrapping up",
  transcribing: "Transcribing",
  summarizing: "Writing the recap",
  done: "Done",
  failed: "Libby couldn't finish",
};

// The steps an ended session goes through before it is done. Only an uploaded
// recording of the table is "detecting": Libby is finding who speaks.
export type SessionStep = "detecting" | "closing" | "transcribing" | "summarizing";

const SESSION_STEPS: readonly SessionStatus[] = [
  "detecting",
  "closing",
  "transcribing",
  "summarizing",
];

// Where a session really is, from one place, for its status pill and banner.
// A hold beats the step it holds up: a session waiting days on the AI settings
// or an outage is "On hold", not "Transcribing". A stalled session (Libby
// stopped partway through, as /admin/failures lists it stuck) is "Stalled",
// not the step it stopped at, and not on hold either: nothing picks it back
// up by itself.
// "Waiting" is neither: nothing is wrong, and the session is written up once
// billing is active (or, already active, when its turn comes).
export type SessionPhase =
  | "recording"
  | "not_recording"
  | "maybe_recording"
  | "processing"
  | "on_hold"
  | "waiting"
  | "stalled"
  | "failed"
  | "done";

// The same check as @rainbot/db's, kept here because this runs in the browser.
export function isBillingWait(
  reason: SessionWaitReason | null,
): reason is "billing" | "billing_queued" {
  return reason === "billing" || reason === "billing_queued";
}

// What a stalled session's banner says, by the step Libby stopped at. Like a
// failure (FAILURE_NEXT) it says Libby is aware of it and looking into it,
// which /admin/failures backs (it lists the run as stuck, with "Restart this
// step"). It promises no time and no retry, and never that Libby picks it
// back up.
const STALLED_NEXT = "Libby is aware of this and looking into it.";
export const STALLED_NOTES: Record<SessionStep, string> = {
  detecting: `Libby stopped partway through finding who is speaking in this session. ${STALLED_NEXT}`,
  closing: `Libby stopped partway through transcribing this session. ${STALLED_NEXT}`,
  transcribing: `Libby stopped partway through transcribing this session. ${STALLED_NEXT}`,
  summarizing: `Libby stopped partway through writing this session's recap. ${STALLED_NEXT}`,
};

// What a stalled recording's banner says: the bot stopped sending audio and
// heartbeats partway through (/admin/failures lists it stuck, with "Stop and
// process what was saved"). It goes back to recording by itself once audio
// or a heartbeat arrives again, so it promises nothing either way.
export const STALLED_RECORDING_NOTE = `Libby stopped hearing from this recording partway through. ${STALLED_NEXT}`;

// The campaign list's line under a stalled session's title, where a hold
// gives its reason.
export const STALLED_SUMMARY = "Libby is looking into it";

// What a finished session says when its world update has stalled: the
// failures page lists it stuck (no world job is left to pick it back up), so
// like a stalled run it says Libby is aware of it and looking into it, and
// never that she picks it back up. Only the world update stopped, so the
// label names it and the note says what of the session is safe, as
// worldUpdateFailedText does. The session page's banner says
// WORLD_STALLED_LABEL and worldStalledNote (its World changes tab doesn't
// repeat it), and the campaign list WORLD_STALLED_SUMMARY under the title.
export const WORLD_STALLED_LABEL = "World update stalled";
export function worldStalledNote(kept: KeptResults): string {
  return `Libby stopped partway through adding this session to the world. ${STALLED_NEXT}${safeNote([kept], "This session's")}`;
}
export const WORLD_STALLED_SUMMARY =
  "Libby stopped adding this to the world and is looking into it";

// While Libby is out of voice, or waits there for someone from the session: the
// session goes on, but nothing is recorded. It says nothing about what was
// recorded before.
export const VOICE_LOST_LABEL = "Not recording";
export const VOICE_LOST_SUMMARY = "Libby is waiting to go on recording";
export const VOICE_LOST_NOTE =
  "Nothing is being recorded right now. Libby will go on as soon as she can.";

// When the bot has not checked in for a few minutes. It may be down, or only
// cut off from the database and still recording, so this never says that
// nothing is recorded. The bot's last word on its voice connection no longer
// counts either.
export const SILENT_LABEL = "May not be recording";
export const SILENT_SUMMARY = "Libby hasn't checked in for several minutes";
export const SILENT_NOTE = `${SILENT_SUMMARY}, so she may not be recording right now.`;

export interface SessionState {
  phase: SessionPhase;
  // The pill's words.
  label: string;
  // The line beside it: what happens next.
  note: string;
  // A hold that doesn't stop the session's phase, shown on its own: a
  // recording session whose clips wait on transcription, or a finished session
  // whose world update waits. Null when there is none or the note says it.
  holdNotice: string | null;
  // A finished session whose world update stalled (worldStalledNote), shown
  // in place of its hold. Null otherwise.
  worldStallNotice: string | null;
}

// `step` is the step an active processing run is on. A session's status names
// it, so it defaults to that; a finished session being regenerated stays done,
// so the page passes the run's step (`session.regeneration.step`) instead.
//
// `stalled` is the session's `stalled` from @rainbot/db: Libby stopped partway
// through its run, or a recording stopped reaching Libby (no clip and no bot
// heartbeat for a while). It goes back to the step, or to recording, on its
// own once the run moves or audio or a heartbeat arrives.
// `worldStalled` is its `worldStalled`: Libby stopped partway through its
// world update, which only a finished session has.
// `recordingDoubt` is its `recordingDoubt`: while recording, the bot is out of
// voice ("voice_lost") or has not checked in for a few minutes ("silent").
// Once it has been silent for long enough the recording reads as stalled.
export function sessionState(input: {
  status: SessionStatus;
  waitingFor: SessionWaitReason | null;
  step?: SessionStep | null;
  stalled?: boolean;
  worldStalled?: boolean;
  // What worldStallNotice may call safe; the campaign list, which shows its
  // own summary instead, leaves it out.
  kept?: KeptResults;
  // A later session is in the world (SessionDetail.laterInWorld).
  laterInWorld?: boolean;
  // Every voice is left out (SessionDetail.everyoneLeftOut), for transcriptNote.
  everyoneLeftOut?: boolean;
  recordingDoubt?: RecordingDoubt | null;
  // How long its audio is kept, while Libby still needs it (SessionDetail.audioKept).
  audioKept?: AudioKept | null;
}): SessionState {
  const { status, waitingFor, audioKept = null } = input;
  if (status === "failed") {
    // Nothing waits on a failed session; Libby stopped.
    return state("failed", status, null);
  }
  const step = input.step ?? (SESSION_STEPS.includes(status) ? (status as SessionStep) : null);
  if (step && input.stalled) {
    return {
      phase: "stalled",
      label: "Stalled",
      note: STALLED_NOTES[step],
      holdNotice: null,
      worldStallNotice: null,
    };
  }
  if (status === "recording" && input.stalled) {
    // No live dot and no "Listening": nothing has reached Libby for a while.
    return {
      phase: "stalled",
      label: "Stalled",
      note: STALLED_RECORDING_NOTE,
      holdNotice: null,
      worldStallNotice: null,
    };
  }
  if (step && waitingFor) {
    const billing = isBillingWait(waitingFor);
    return {
      phase: billing ? "waiting" : "on_hold",
      label: billing ? "Waiting" : "On hold",
      note: sessionWaitNotice(waitingFor, step, audioKept),
      holdNotice: null,
      worldStallNotice: null,
    };
  }
  if (step) {
    return {
      ...state("processing", step, null),
      note: sessionProgressNote(step, input.laterInWorld),
    };
  }
  if (status === "done" && input.worldStalled) {
    const kept = input.kept ?? { hasRecap: false, hasTranscript: false };
    return { ...state("done", status, null), worldStallNotice: worldStalledNote(kept) };
  }
  const hold = waitingFor ? sessionWaitNotice(waitingFor, status, audioKept) : null;
  if (status === "recording" && input.recordingDoubt === "silent") {
    return { ...state("maybe_recording", status, hold), label: SILENT_LABEL, note: SILENT_NOTE };
  }
  if (status === "recording" && input.recordingDoubt === "voice_lost") {
    return {
      ...state("not_recording", status, hold),
      label: VOICE_LOST_LABEL,
      note: VOICE_LOST_NOTE,
    };
  }
  if (status === "recording" && waitingFor === "billing") {
    // The hold says when the recap comes, so no line promising it at the
    // session's end.
    return { ...state("recording", status, hold), note: "" };
  }
  return state(status === "recording" ? "recording" : "done", status, hold);
}

function state(
  phase: SessionPhase,
  status: SessionStatus,
  holdNotice: string | null,
): SessionState {
  return {
    phase,
    label: SESSION_STATUS_LABELS[status],
    note: sessionProgressNote(status),
    holdNotice,
    worldStallNotice: null,
  };
}

// What the transcript tab says about lines still to come, from the same state
// as the banner: null when there is nothing to add. `hasLines` is whether any
// line is showing. Only a transcription hold stops the transcript; Libby picks
// it back up when the hold clears, so it says so.
//
// `failureShown`: the session page's failure panel already says Libby couldn't
// finish, so the tab doesn't repeat it.
export function transcriptNote(
  input: Parameters<typeof sessionState>[0],
  hasLines: boolean,
  failureShown = false,
): { text: string; listening: boolean } | null {
  const { phase } = sessionState(input);
  // A finished session's lines may be there, but hidden.
  const none = input.everyoneLeftOut
    ? "Every voice in this session was left out in Who's who, so there are no lines to show."
    : "This session has no transcript.";
  if (phase === "stalled") {
    // Libby stopped partway through: what is here stays, and nothing more is
    // promised. A finished session being regenerated keeps its transcript.
    if (hasLines) return null;
    return {
      text: input.status === "done" ? none : "This session has no transcript yet.",
      listening: false,
    };
  }
  // A finished session's wait is for its world update, and one writing its
  // recap has its transcript.
  if (
    isBillingWait(input.waitingFor) &&
    !["summarizing", "done"].includes(input.step ?? input.status)
  ) {
    return { text: billingTranscriptNote(input, hasLines), listening: false };
  }
  // Held for the storage: the lines there are stay, and the banner says why no
  // more come. A finished session's wait is for its world update, unless it is
  // being transcribed again.
  if (
    input.waitingFor === "storage_unreachable" &&
    phase !== "failed" &&
    (input.status !== "done" || (input.step && input.step !== "summarizing"))
  ) {
    if (hasLines) return null;
    return {
      text: "Libby will add the transcript once she can get to the recording again.",
      listening: false,
    };
  }
  const transcriptionHeld = input.waitingFor?.startsWith("transcription_") ?? false;
  if (input.status === "done" && input.step) {
    // A regeneration: the finished transcript stays until a re-transcription
    // publishes, and rewriting the recap doesn't touch it.
    if (input.step === "summarizing") {
      return hasLines ? null : { text: none, listening: false };
    }
    if (transcriptionHeld) {
      return {
        text: hasLines
          ? "Libby will finish the new transcript once transcription picks back up. This one stays here until then."
          : "Libby will add the transcript once transcription picks back up.",
        listening: false,
      };
    }
    return {
      text: hasLines
        ? "Libby is re-transcribing this session. This transcript stays here until the new one is ready."
        : "Libby is re-transcribing this session now.",
      listening: false,
    };
  }
  if (
    transcriptionHeld &&
    ["recording", "not_recording", "maybe_recording", "on_hold"].includes(phase)
  ) {
    return {
      text: hasLines
        ? "Libby will add the rest of the transcript once transcription picks back up."
        : "Libby will add the transcript once transcription picks back up.",
      listening: false,
    };
  }
  const step = input.step ?? input.status;
  if (phase === "not_recording") {
    return {
      text: hasLines
        ? "New lines appear once Libby is recording again."
        : "The transcript starts once Libby is recording again.",
      listening: false,
    };
  }
  if (phase === "maybe_recording") {
    return {
      text: hasLines
        ? "New lines appear once Libby checks in again."
        : "The transcript starts once Libby checks in again.",
      listening: false,
    };
  }
  if (phase === "recording") {
    return {
      text: hasLines
        ? "Listening. New lines appear a few seconds after they are spoken."
        : "Listening for transcription snippets…",
      listening: true,
    };
  }
  if ((phase === "processing" || phase === "on_hold") && step === "detecting") {
    return {
      text: "Libby adds the transcript here once she has worked out who is speaking.",
      listening: false,
    };
  }
  if (phase === "processing" && (step === "closing" || step === "transcribing")) {
    return {
      text: hasLines
        ? "Libby is transcribing the last clips."
        : "Libby is transcribing this session now.",
      listening: false,
    };
  }
  if (hasLines) return null;
  return {
    text:
      phase === "failed" && !failureShown
        ? "Libby couldn't finish this session, so it has no transcript."
        : none,
    listening: false,
  };
}

// The transcript tab while clips wait for billing.
function billingTranscriptNote(
  input: { status: SessionStatus; waitingFor: SessionWaitReason | null },
  hasLines: boolean,
): string {
  const when =
    input.waitingFor === "billing"
      ? "once a subscription is active for this campaign"
      : "when this session's turn comes";
  if (input.status === "done") {
    return hasLines
      ? `Libby will make the new transcript ${when}. This one stays here until then.`
      : `Libby will add the transcript ${when}.`;
  }
  return `Libby will add ${hasLines ? "the rest of the transcript" : "the transcript"} ${when}.`;
}

// Whether a campaign has recorded a session, for the DM's Get started
// checklist. A session still recording or being written up counts: the DM has
// done the step, and asking them to run /start again would mislead. A failed
// session doesn't, since Libby has nothing from it to show.
export function hasRecordedSession(sessions: readonly { status: SessionStatus }[]): boolean {
  return sessions.some((session) => session.status !== "failed");
}

// The line under a session's live banner: what happens next, true to where the
// session really is. Only a recording session is still waiting for its end; an
// uploaded or stopped session has ended and is being processed. Once a later
// session is in the world (`laterInWorld`), such as when a failed one is run
// again, its world changes won't come, so the line promises only the recap.
export function sessionProgressNote(status: SessionStatus, laterInWorld = false): string {
  if (laterInWorld && ["closing", "transcribing", "summarizing"].includes(status)) {
    return "The session has ended. The recap appears here once Libby finishes it.";
  }
  switch (status) {
    case "recording":
      return "The recap and world changes appear here once the session ends.";
    case "detecting":
      return "Libby is working out who is speaking in the recording. Then she transcribes it and asks you to name the voices.";
    case "closing":
    case "transcribing":
      return "The session has ended. The recap and world changes appear here once Libby finishes them.";
    case "summarizing":
      return "The session has ended. Libby is writing the recap and world changes now.";
    case "done":
      return "The recap and world changes are ready.";
    case "failed":
      return "Libby couldn't finish this session, so it has no recap or world changes.";
  }
}

// The recap tab when there is no recap. A failed session will not get one on
// its own, so it says so rather than promising one. When the session page's
// failure panel already says Libby couldn't finish, the tab doesn't repeat it.
// The World changes tab for a finished session whose world update gave up,
// unless a recap rewrite is about to put it back (failedWorldNote). Like a
// failed session (FAILURE_NEXT), it says Libby is aware of it and looking into
// it, which /admin/failures backs: it lists the failed update for site
// admins, with Run again. It promises no time and says the recap and
// transcript are safe when the session has them (safeNote), since a world
// update never touches them.
export function worldUpdateFailedText(kept: KeptResults): string {
  return `Libby couldn't add this session to the world. Libby is aware of this and looking into it.${safeNote([kept], "This session's")}`;
}

// The same once a later session is in the world: Libby adds sessions in order,
// so there is nothing left for her to look into.
export function worldTooLateText(kept: KeptResults): string {
  return `Libby couldn't add this session to the world, and a later session has been added since, so she can't add it any more.${safeNote([kept], "This session's")}`;
}

// While its notes may hold what a voice left out in Who's who said, the world
// can't have a session: told to an admin who runs its world update again.
export function worldNotesWithheldMessage({ hasRecap }: Pick<KeptResults, "hasRecap">): string {
  return `Libby won't add this session to the world until its recap is ${hasRecap ? "rewritten" : "written"}.`;
}

// The tab for a session the world passed over for that, while it can still
// join. Without a number of voices (names saved before Libby kept them) it
// isn't known whether one was left out since.
export function worldNotesWithheldText(voices: number, kept: KeptResults): string {
  if (voices === 0) return worldNotesWithheldMessage(kept);
  const [left, them] =
    voices === 1 ? ["A voice was left out", "it"] : ["Some voices were left out", "them"];
  return `Libby hasn't added this session to the world. ${left} in Who's who, and she couldn't finish a recap that leaves ${them} out.`;
}

// The tab for a session without notes: nobody spoke, or everyone who did is
// left out in Who's who.
export const WORLD_NO_NOTES_TEXT = "This session had no notes for Libby to update the world from.";

// The tab for a session Libby finished only after a later one was in the world,
// such as one that failed and was run again.
export function worldFinishedTooLateText(kept: KeptResults): string {
  return `A later session was added to the world before Libby finished this one, so she can't add it any more.${safeNote([kept], "This session's")}`;
}

const LATER_SESSION_IN_WORLD =
  "A later session is already in the world, and Libby adds sessions in order, so she can't add this one any more.";

// The tab for a session the world went past: one that has no notes, such as a
// failed one being run again, or one it skipped, for having none then or for
// notes with what a voice left out said, whatever became of them since.
export function worldPassedText(kept: KeptResults): string {
  return `${LATER_SESSION_IN_WORLD}${safeNote([kept], "This session's")}`;
}

// Told to an admin who runs a world update again, and by its entry on the
// failures page, once a later session is in the world.
export function worldPassedMessage(kept: KeptResults): string {
  return `A later session has been added to the world since, and Libby adds sessions in order, so she can't add this one any more.${safeNote([kept], "Its")}`;
}

// What the delete dialog says goes: `unrecapped` is the deletion plan's, set
// for a session waiting for billing with no recap, and says whether Libby has
// transcribed any of it.
export function deletionWarning(unrecapped: { transcribed: boolean } | null): string {
  if (!unrecapped) {
    return "Libby will remove this session's recording, transcript and recap for good. This can't be undone.";
  }
  return unrecapped.transcribed
    ? "Libby hasn't finished writing up this session. Deleting it removes the recording, and anything written from it so far, for good, so it will never get a recap. This can't be undone."
    : "Libby hasn't transcribed this session or written its recap yet. Deleting it removes the recording for good, so it will never get either. This can't be undone.";
}

export function recapEmptyText(status: SessionStatus, failureShown = false): string {
  switch (status) {
    case "failed":
      return failureShown
        ? "This session has no recap."
        : "Libby couldn't finish this session, so it has no recap.";
    case "done":
      return "This session has no recap.";
    default:
      return "Libby hasn't written the recap yet.";
  }
}

// A session's title, or until the recap names it "Session 3 · Dec 18" (just
// the date when its number is unknown). Used everywhere a session is listed or
// headed, so an untitled session reads the same in each place. Pages pass
// `readerTimeZone()` so the date is the reader's day.
// What a session is named by: its title, or its number and date.
export interface SessionName {
  title: string | null;
  number?: number | null;
  startedAt: Date | string | number;
}

export function sessionTitle(session: SessionName, timeZone?: string): string {
  if (session.title) return session.title;
  const date = formatDate(session.startedAt, "dayMonth", timeZone);
  return session.number ? `Session ${session.number} · ${date}` : date;
}

// Why Libby has paused a session, for the session page: until the AI settings
// are fixed, until a service Libby can't reach answers again, or until a busy
// one has room. Libby carries on by itself either way, so each says so. A
// finished session can only be waiting on its world update.
//
// What backs "pick this back up": held work is requeued with a delay instead
// of failing (worker session-worker.ts, via waitSegmentTranscription,
// waitProcessingRun and waitWorldUpdate in @rainbot/db). A settings wait looks
// again on its own schedule (aiWaitSeconds). An outage wait wakes when the
// provider's next probe is due, and checkAiService in worker outage.ts sends
// the work's requests again once a probe gets an answer. A busy wait wakes at
// its own turn (releaseFor in worker busy.ts), checkBusy lets one request
// through once the hold runs out, and any answer but another 429 ends the
// busy period (busyAnswered). Only after AI_OUTAGE_MAX_HOLD_HOURS (7 days by
// default, counted from when the provider went down or became busy) does held
// work fail instead.
//
// `audioKept` is set while there is a limit on audio and Libby still needs this
// session's: the wait may outlast it, so each says until when it is all there.
export function sessionWaitNotice(
  reason: SessionWaitReason,
  status: SessionStatus,
  audioKept: AudioKept | null = null,
): string {
  if (audioKept && isBillingWait(reason)) {
    const limited = limitedBillingNotice(reason, status, audioKept);
    if (limited) return limited;
  }
  const kept = audioKept && audioKeptNote(audioKept);
  const notice = waitNotice(reason, status);
  return kept ? `${notice} ${kept}` : notice;
}

// Null where the usual words are true with a limit too.
function limitedBillingNotice(
  reason: "billing" | "billing_queued",
  status: SessionStatus,
  audioKept: AudioKept,
): string | null {
  if (status === "recording") {
    return reason === "billing"
      ? `Libby is recording as usual and will keep the audio for ${keepsFor(audioKept.days)}. If a subscription is active for this campaign by then, she'll write the transcript and recap.`
      : null;
  }
  const kept = audioKeptNote(audioKept);
  if (!kept) return null;
  if (reason === "billing_queued") {
    return `Libby is catching up on this campaign, oldest session first, and this one is in line. ${kept}`;
  }
  const after = audioKept.passed
    ? ""
    : " After that some may be gone, and she can't write up what's missing.";
  return `Libby will write the recap once a subscription is active for this campaign. ${kept}${after}`;
}

function waitNotice(reason: SessionWaitReason, status: SessionStatus): string {
  const resume = "Libby will pick it back up as soon as";
  switch (reason) {
    // Billing: the page puts the link to subscribe, renew or sponsor after
    // these (billingWaitLink). Nothing here fails or runs out.
    case "billing":
      if (status === "recording") {
        return "Libby is recording as usual. The transcript and recap will wait until a subscription is active for this campaign.";
      }
      return status === "done"
        ? "Libby will add this session to the world once a subscription is active for this campaign."
        : "Libby has the recording and will write the recap once a subscription is active for this campaign.";
    case "billing_queued":
      if (status === "recording") {
        return "Libby is recording. She'll start on the transcript in a moment.";
      }
      return status === "done"
        ? "This session is in line, and Libby will add it to the world soon."
        : "Libby has the recording. She's catching up on this campaign, oldest session first, and this one is in line.";
    case "transcription_no_model":
      return `Libby can't transcribe this session yet: no transcription model is set up. ${resume} one is.`;
    case "transcription_unsupported":
      return `Libby can't transcribe this session yet: the transcription model Libby was given can't turn audio into text. ${resume} it has one that can.`;
    case "transcription_refused":
      return `Libby can't transcribe this session yet: the transcription service won't accept Libby's key. ${resume} it does.`;
    case "recaps_no_model":
      return status === "done"
        ? `Libby can't add this session to the world yet: no model is set up for recaps. ${resume} one is.`
        : `Libby can't write this session's recap yet: no model is set up for recaps. ${resume} one is.`;
    case "storage_unreachable":
      return status === "done"
        ? "Libby can't get to this session's notes right now. She'll keep trying and add the session to the world as soon as she can."
        : "Libby can't get to her stored recordings and transcripts right now. She'll keep trying and pick this back up as soon as she can.";
    case "transcription_unreachable":
      return "Libby can't reach the transcription service right now. Libby will keep trying and pick this back up as soon as it answers.";
    case "diarization_no_model":
      return `Libby can't tell the voices in this recording apart yet: no speaker detection model is set up. ${resume} one is.`;
    case "diarization_unsupported":
      return `Libby can't tell the voices in this recording apart yet: the speaker detection model Libby was given doesn't say who is speaking. ${resume} it has one that does.`;
    case "diarization_refused":
      return `Libby can't tell the voices in this recording apart yet: the speaker detection service won't accept Libby's key. ${resume} it does.`;
    case "diarization_unreachable":
      return "Libby can't reach the speaker detection service right now. Libby will keep trying and pick this back up as soon as it answers.";
    case "recaps_unreachable":
      return status === "done"
        ? "Libby can't reach the service that adds sessions to the world right now. Libby will keep trying and pick this back up as soon as it answers."
        : "Libby can't reach the service that writes recaps right now. Libby will keep trying and pick this back up as soon as it answers.";
    // A provider answering 429 Too Many Requests (up, but with no room yet),
    // or one slower to answer than its timeout: both wait under these
    // reasons, so the words fit either.
    case "transcription_busy":
      return "Libby's transcription service is busy or answering slowly right now. Libby will keep trying for a while and pick this back up as soon as it answers.";
    case "diarization_busy":
      return "Libby's speaker detection service is busy or answering slowly right now. Libby will keep trying and pick this back up as soon as it answers.";
    case "recaps_busy":
      return status === "done"
        ? "Libby's AI service is busy or answering slowly right now. Libby will keep trying and add this session to the world as soon as it answers."
        : "Libby's AI service is busy or answering slowly right now. Libby will keep trying and pick this back up as soon as it answers.";
  }
}

// Shown to admins on a finished session whose newest regeneration failed. The
// session keeps what it had, so the note says what still stands and that the
// admin can regenerate it from the session menu. With a voice left out since
// (`leftOut`), the transcript isn't as before: its lines are hidden. Without a
// recap there are no earlier results to speak of: a finished session has none
// only when its transcript has no lines either.
export function failedRegenerationNote(
  kind: ProcessingRunKind,
  { leftOut = false, hasRecap = true } = {},
): { title: string; text: string } {
  const retranscribed = kind === "retranscription";
  const what = retranscribed
    ? "Libby couldn't finish re-transcribing this session"
    : `Libby couldn't finish ${hasRecap ? "rewriting" : "writing"} this session's recap`;
  const trouble = `${what} and is looking into it.`;
  if (!hasRecap) {
    return {
      title: retranscribed ? "Not regenerated." : "No recap.",
      text: `${trouble} You can run it again from the session menu.`,
    };
  }
  return {
    title: "Not regenerated.",
    text: `${trouble} The ${leftOut ? "recap" : "recap, transcript"} and world changes here are the ones from before. You can regenerate it from the session menu.`,
  };
}

// What a finished session says when the names in Who's who changed since its
// recap was written and nothing is rewriting it (recapNamesBehind). A site
// admin who sees failedRegenerationNote doesn't get this one as well.
export const RECAP_NAMES_BEHIND_NOTE =
  "The names in Who's who have changed since Libby wrote this recap, so it may still use the earlier ones. Libby couldn't finish rewriting it and is looking into it.";

// Over a recap or record written before voices were left out in Who's who, until
// it is rewritten or they are brought back. The transcript hides their lines at
// once; this may still hold what they said. `failed` is for the recap when
// nothing is rewriting it any more, instead of RECAP_NAMES_BEHIND_NOTE.
export function leftOutNote(
  what: "recap" | "record",
  voices: number,
  failed: { renamed: boolean } | null = null,
): string | null {
  if (voices === 0) return null;
  const [left, said] =
    voices === 1
      ? ["a voice was left out", "what that person said"]
      : ["some voices were left out", "what those people said"];
  const [others, names] = failed?.renamed
    ? [" and other names changed", " and use the earlier names"]
    : ["", ""];
  const note = `Libby wrote this ${what} before ${left}${others} in Who's who, so it may still contain ${said}${names}.`;
  return failed ? `${note} She couldn't finish rewriting it and is looking into it.` : note;
}

// The banner over a finished session while Libby regenerates it: a recap
// rewrite, a re-transcription or a failed-clip retry. The session stays done
// and keeps its recap and transcript until the run publishes, so the banner
// says so. A hold reads as on hold, with the same reason as anywhere else;
// the run resumes by itself when it clears. A stalled run says Libby stopped
// partway and is looking into it, and that what is here is from before.
// Promises no time. `held` is for the amber banner: on hold or stalled.
export function regenerationBanner(
  regeneration: { step: SessionStep } | null,
  waitingFor: SessionWaitReason | null,
  stalled = false,
): { held: boolean; label: string; note: string } | null {
  if (!regeneration) return null;
  const { step } = regeneration;
  const transcribing = step === "closing" || step === "transcribing";
  const { phase, note } = sessionState({ status: "done", waitingFor, step, stalled });
  if (phase === "stalled") {
    return {
      held: true,
      label: "Stalled",
      note: transcribing
        ? "Libby stopped partway through re-transcribing this session and is looking into it. The transcript and recap here are the ones from before."
        : "Libby stopped partway through rewriting this session's recap and is looking into it. The recap here is the one from before.",
    };
  }
  if (phase === "waiting") {
    const when =
      waitingFor === "billing"
        ? "once a subscription is active for this campaign"
        : "when this session's turn comes";
    return {
      held: false,
      label: "Waiting",
      note: transcribing
        ? `Libby will re-transcribe this session ${when}. The current transcript and recap stay here meanwhile.`
        : `Libby will rewrite the recap ${when}. The current one stays here meanwhile.`,
    };
  }
  if (phase === "on_hold") {
    const keeps = transcribing
      ? "The current transcript and recap stay here meanwhile."
      : "The current recap stays here meanwhile.";
    return { held: true, label: "On hold", note: `${note} ${keeps}` };
  }
  return transcribing
    ? {
        held: false,
        label: "Re-transcribing",
        note: "Libby is re-transcribing this session. The current transcript and recap stay here until the new ones are ready.",
      }
    : {
        held: false,
        label: "Rewriting the recap",
        note: "Libby is rewriting the recap. The current one stays here until the new one is ready.",
      };
}

// Why an admin can't retry a session's world update yet, true to where the
// session is. A regeneration keeps the session done but holds the world
// chain. When it publishes a new ledger, completeProcessingRun puts a failed
// update back in the chain itself while no later session is in the world
// (requeueWorldUpdate), so the message says so where that is sure:
// `after` is getWorldUpdateAfterRegeneration. A re-transcription that hears
// no speech writes no ledger, and nobody can know that in advance.
export function worldRetryBlockedMessage(
  session: { status: SessionStatus; regeneration: { kind: ProcessingRunKind } | null },
  after: WorldUpdateAfterRegeneration | null = null,
): string {
  if (session.regeneration) {
    if (after === "later-sessions") {
      return LATER_SESSION_IN_WORLD;
    }
    if (after === "available") {
      return session.regeneration.kind === "retranscription"
        ? "Libby will add this session to the world once the re-transcription finishes, if it hears any speech. If it hears none, the world update stays failed."
        : "Libby will add this session to the world once the regeneration finishes.";
    }
    return "Libby is regenerating this session. If the world update is still failed once that finishes, use Run again in the session menu.";
  }
  if (session.status === "failed") {
    return "Libby couldn't finish this session, so it can't add it to the world.";
  }
  return "Libby has to finish this session before it can add it to the world.";
}

// The World changes tab's note for a failed world update, for everyone in
// the campaign. Only a recap rewrite is sure to write a new ledger, so only
// then, and only while no later session is in the world, does Libby promise
// to try again (see worldRetryBlockedMessage). Once one is, the page shows
// worldTooLateText instead.
export function failedWorldNote(
  regeneration: { kind: ProcessingRunKind } | null,
  after: WorldUpdateAfterRegeneration | null,
  kept: KeptResults,
): string {
  if (regeneration?.kind === "inference" && after === "available") {
    return "Libby couldn't add this session to the world. Libby will try again once it finishes rewriting the recap.";
  }
  return worldUpdateFailedText(kept);
}

// sessionWaitNotice as one short line for lists such as the campaign page's
// sessions, where it stands in for the status word. Covers every hold, for
// the AI settings, an AI service outage, a busy provider or the storage; none
// is a failure.
export function sessionWaitSummary(
  reason: SessionWaitReason,
  status: SessionStatus,
  audioKept: AudioKept | null = null,
): string {
  if (audioKept && isBillingWait(reason)) {
    if (reason === "billing" && status === "recording") {
      return `The recap needs an active subscription within ${keepsFor(audioKept.days)}`;
    }
    const kept = audioKeptSummary(audioKept);
    if (kept) return `${waitSummary(reason, status)}. ${kept}`;
  }
  return waitSummary(reason, status);
}

function waitSummary(reason: SessionWaitReason, status: SessionStatus): string {
  switch (reason) {
    case "billing":
      if (status === "recording") return "The recap will wait for an active subscription";
      return status === "done"
        ? "Libby will add this to the world once a subscription is active"
        : "Recorded. The recap waits for an active subscription";
    case "billing_queued":
      return status === "done" ? "In line to join the world" : "Recorded. In line for its recap";
    case "transcription_no_model":
      return "Libby is waiting on a transcription model";
    case "transcription_unsupported":
      return "Libby is waiting on a transcription model that handles audio";
    case "transcription_refused":
      return "Libby is waiting on the transcription service to accept its key";
    case "recaps_no_model":
      return status === "done"
        ? "Libby is waiting on a recaps model to add this to the world"
        : "Libby is waiting on a recaps model";
    case "storage_unreachable":
      return status === "done"
        ? "Libby is waiting to get to this session's notes"
        : "Libby is waiting to get to her stored recordings";
    case "transcription_unreachable":
      return "Libby is waiting on the transcription service to answer";
    case "recaps_unreachable":
      return status === "done"
        ? "Libby is waiting on its AI service to answer before adding this to the world"
        : "Libby is waiting on the service that writes recaps to answer";
    case "diarization_no_model":
      return "Libby is waiting on a speaker detection model";
    case "diarization_unsupported":
      return "Libby is waiting on a speaker detection model that says who is speaking";
    case "diarization_refused":
      return "Libby is waiting on the speaker detection service to accept its key";
    case "diarization_unreachable":
      return "Libby is waiting on the speaker detection service to answer";
    // Busy (429) or slow: both wait under these reasons.
    case "diarization_busy":
      return "Libby is waiting on the busy or slow speaker detection service";
    case "transcription_busy":
      return "Libby is waiting on the busy or slow transcription service";
    case "recaps_busy":
      return status === "done"
        ? "Libby is waiting on her busy or slow AI service before adding this to the world"
        : "Libby is waiting on her busy or slow AI service";
  }
}

// The transcript find bar's hint. While lines are still coming it searches
// what is there so far, and new ones are highlighted as they arrive. While
// Libby has stalled, or isn't or may not be recording, it promises none.
export function findHint(input: { live: boolean; stopped: boolean; timeline: boolean }): string {
  if (input.live) {
    return input.stopped
      ? "Searches the whole session so far."
      : "Searches the whole session so far. New matches are highlighted as they arrive.";
  }
  return input.timeline
    ? "Searches the whole session. Matches also show on the timeline."
    : "Searches the whole session.";
}

// A room recording's steps still to do while it waits for billing.
export const WAITING_STEPS = {
  detecting: "Find who is speaking",
  transcribing: "Transcribe",
  summarizing: "Write the recap",
} as const;

// The row of a room recording's steps panel for the step it is on. While
// Libby works it is "now" (◐, and a bar for transcribing). Once the session
// has stalled the step is stopped: no ◐ and no bar, since nothing is moving,
// and the words say Libby stopped partway (the banner above says she is
// looking into it). Finished steps are shown as they are elsewhere.
export function roomStepRow(
  step: "detecting" | "transcribing" | "summarizing",
  stalled: boolean,
  counts: { transcribed: number; turns: number } = { transcribed: 0, turns: 0 },
  waiting = false,
): { stopped: boolean; marker: string; text: string; bar: number | null } {
  const doing = {
    detecting: "Finding who is speaking",
    transcribing: "Transcribing",
    summarizing: "Writing the recap and world updates",
  }[step];
  const turns =
    step === "transcribing"
      ? `${counts.transcribed.toLocaleString()} of ${counts.turns.toLocaleString()} turns`
      : null;
  if (stalled) {
    // The step first, then that it stopped. The marker is a still square,
    // not a pause sign: nothing will resume it by itself.
    const stoppedText = {
      detecting: "Finding who is speaking stopped partway",
      transcribing: `Transcription stopped partway · ${turns}`,
      summarizing: "Recap and world updates stopped partway",
    }[step];
    return { stopped: true, marker: "■", text: stoppedText, bar: null };
  }
  if (waiting) {
    // Nothing is moving, and nothing is wrong: a step still to do, or to go on
    // with when billing lapsed partway through it.
    const toDo = WAITING_STEPS[step];
    const text = counts.transcribed > 0 && turns ? `${toDo} · ${turns}` : toDo;
    return { stopped: false, marker: "○", text, bar: null };
  }
  return {
    stopped: false,
    marker: "◐",
    text: turns ? `${doing} · ${turns}` : doing,
    bar: step === "transcribing" ? counts.transcribed / Math.max(1, counts.turns) : null,
  };
}

// What "Run again" does for a per-player session with tracks that were never
// cut into clips, after its question.
export const UNSPLIT_TRACKS_CONFIRM =
  "Libby cuts up the recordings she didn't get to, transcribes what's missing, and writes the recap and title. What she has already transcribed stays.";
