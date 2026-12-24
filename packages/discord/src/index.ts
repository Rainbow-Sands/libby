import { keepRegisteringCommands, startBot } from "./discord.ts";
import { leaveForgottenChannels } from "./gateway.ts";
import { recoverSessions } from "./recovery.ts";
import { finishStoppedNotices } from "./stop-report.ts";
import { startUnsavedClipRetries } from "./unsaved-clips.ts";
import { watchDisks } from "./disk.ts";
import { prepareRecordingsDirs } from "./folder-choice.ts";
import { keepBringingNotesHome } from "./note-places.ts";
import { checkRecordingsFolder } from "./recordings-check.ts";
import { startReminderScheduler } from "./reminders.ts";
import { warnAboutSharedBucket } from "@rainbot/storage";
import {
  announceAudioLimit,
  isDatabaseUnreachable,
  keepLogPrivate,
  limitQueries,
  startJobQueue,
} from "@rainbot/db";
import { getActiveSessions, getEndings } from "./recording.ts";
import { createProcessShutdown } from "./session-shutdown.ts";
import type { Client } from "discord.js";

keepLogPrivate();
// A query that never answers would hold up a clip or a session for good.
limitQueries();
warnAboutSharedBucket();
void announceAudioLimit("discord");

// Command handlers can't reach here (runCommand catches them). Anything else
// may have left session state half-finished, so log it and exit: the
// container restarts and recoverSessions() repairs that state.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection, exiting so recovery can run:", reason);
  process.exit(1);
});

// A deploy or container restart sends SIGTERM. Save the clips being recorded
// and leave the sessions open for recovery instead of dying mid-clip.
let bot: Client | undefined;
const stopping = new AbortController();
const shutdown = createProcessShutdown({
  sessions: getActiveSessions,
  endings: getEndings,
  disconnect: () => bot?.destroy(),
  exit: (code) => process.exit(code),
});
const stop = (cause: Parameters<typeof shutdown>[0]) => {
  stopping.abort();
  void shutdown(cause);
};
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop(signal));

// Not waited for, and whatever needs the queue starts it again. Without a
// database Libby still has to be there: she remembers who tells her to stop, and
// rejoins the sessions a restart cut off as soon as it is back (recovery.ts).
// Nor does any other error keep her from recording: clips wait on disk.
void startJobQueue().catch((error: unknown) => {
  console.error(
    isDatabaseUnreachable(error)
      ? "The database is away or refuses Libby, starting without it:"
      : "The job queue could not be started, so nothing is transcribed until it can:",
    error,
  );
});
// Before anything reads the recordings folders: one that hangs would stop the bot.
await watchDisks(stopping.signal);
await prepareRecordingsDirs();
keepBringingNotesHome(stopping.signal);
void checkRecordingsFolder();
void keepRegisteringCommands(stopping.signal);
// Without Discord nothing is recorded, and only a new process logs in again.
({ bot } = await startBot({
  onGone: (failure) => stop({ failure }),
  signal: stopping.signal,
}));
leaveForgottenChannels(bot);
// recoverSessions handles each session's errors itself and retries failed
// sessions in the background; this catch keeps any error it missed from
// exiting the process, which would restart into the same error.
await recoverSessions(bot).catch((error: unknown) => {
  console.error("[recovery] session recovery failed:", error);
});
void finishStoppedNotices(bot);
startUnsavedClipRetries({ signal: stopping.signal });
startReminderScheduler(bot);
