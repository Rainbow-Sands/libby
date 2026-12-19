import type { AiWaitReason, SessionStatus } from "@rainbot/db";

// Status words people see. A failed session says plainly that Libby stopped:
// nothing retries it on its own. "closing" is the bot finishing the last clips.
export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  recording: "Recording",
  closing: "Wrapping up",
  transcribing: "Transcribing",
  summarizing: "Writing the recap",
  done: "Done",
  failed: "Libby couldn't finish",
};

// Whether a campaign has recorded a session, for the DM's Get started
// checklist. A session still recording or being written up counts: the DM has
// done the step, and asking them to run /start again would mislead. A failed
// session doesn't, since Libby has nothing from it to show.
export function hasRecordedSession(sessions: readonly { status: SessionStatus }[]): boolean {
  return sessions.some((session) => session.status !== "failed");
}

// The line under a session's live banner: what happens next, true to where the
// session really is. Only a recording session is still waiting for its end; an
// uploaded or stopped session has ended and is being processed.
export function sessionProgressNote(status: SessionStatus): string {
  switch (status) {
    case "recording":
      return "The recap and world changes appear here once the session ends.";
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
// its own, so it says so rather than promising one.
export function recapEmptyText(status: SessionStatus): string {
  switch (status) {
    case "failed":
      return "Libby couldn't finish this session, so it has no recap.";
    case "done":
      return "This session has no recap.";
    default:
      return "Libby hasn't written the recap yet.";
  }
}

// A session's title, or until the recap names it "Session 3 · Dec 18" (just
// the date when its number is unknown). Used everywhere a session is listed or
// headed, so an untitled session reads the same in each place.
export function sessionTitle(session: {
  title: string | null;
  number?: number | null;
  startedAt: Date | string;
}): string {
  if (session.title) return session.title;
  const date = new Date(session.startedAt).toLocaleDateString("en-CA", {
    month: "short",
    day: "numeric",
  });
  return session.number ? `Session ${session.number} · ${date}` : date;
}

// Why Libby has paused a session, for the session page: until the AI settings
// are fixed, or until a service Libby can't reach answers again. Libby carries
// on by itself either way, so each says so. A finished session can only be
// waiting on its world update.
export function sessionWaitNotice(reason: AiWaitReason, status: SessionStatus): string {
  const resume = "Libby will pick it back up as soon as";
  switch (reason) {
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
    case "transcription_unreachable":
      return "Libby can't reach the transcription service right now. Libby will keep trying and pick this back up as soon as it answers.";
    case "recaps_unreachable":
      return status === "done"
        ? "Libby can't reach the service that adds sessions to the world right now. Libby will keep trying and pick this back up as soon as it answers."
        : "Libby can't reach the service that writes recaps right now. Libby will keep trying and pick this back up as soon as it answers.";
  }
}
