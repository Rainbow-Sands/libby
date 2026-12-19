import type { SessionStatus } from "@rainbot/db";

// Status words people see. A failed session is Libby's problem to fix, in
// Libby's voice; "closing" is the bot finishing the last clips.
export const SESSION_STATUS_LABELS: Record<SessionStatus, string> = {
  recording: "Recording",
  closing: "Wrapping up",
  transcribing: "Transcribing",
  summarizing: "Writing the recap",
  done: "Done",
  failed: "Libby's on it",
};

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
