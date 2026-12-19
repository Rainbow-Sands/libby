import { registerCommands, startBot } from "./discord.ts";
import { recoverSessions } from "./recovery.ts";
import { startReminderScheduler } from "./reminders.ts";
import { startJobQueue } from "@rainbot/db";

// Log a stray rejection instead of letting it crash the bot mid-recording.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled promise rejection:", reason);
});

await startJobQueue();
await registerCommands();
const { bot } = await startBot();
await recoverSessions(bot);
startReminderScheduler(bot);
