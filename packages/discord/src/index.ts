import { registerCommands, startBot } from "./discord.ts";
import { recoverSessions } from "./recovery.ts";
import { startReminderScheduler } from "./reminders.ts";
import { startJobQueue } from "@rainbot/db";

// Command handlers can't reach here (runCommand catches them). Anything else
// may have left session state half-finished, so log it and exit: the
// container restarts and recoverSessions() repairs that state.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection, exiting so recovery can run:", reason);
  process.exit(1);
});

await startJobQueue();
await registerCommands();
const { bot } = await startBot();
// recoverSessions handles each session's errors itself and retries failed
// sessions in the background; this catch keeps any error it missed from
// exiting the process, which would restart into the same error.
await recoverSessions(bot).catch((error: unknown) => {
  console.error("[recovery] session recovery failed:", error);
});
startReminderScheduler(bot);
