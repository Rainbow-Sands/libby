import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type CommandInteraction,
} from "discord.js";
import { getActiveSession, getUnfinishedShutdown } from "../recording.ts";
import { readStopped } from "./dm-access.ts";
import { announce, formatDuration, privately } from "./replies.ts";
import { checkRecordingControl } from "./recording-control.ts";

export const UNFINISHED_SHUTDOWN_REPLY =
  "Libby stopped recording but couldn't save the session yet. She'll keep trying, or you can run `/stop` again to retry now.";
const SHUTDOWN_RETRIED_MESSAGE =
  "Libby has saved the previous recording. The recap will be posted here when it's ready.";

export const stop = {
  data: new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop recording and start transcription")
    .setContexts(InteractionContextType.Guild),
  handler: async (interaction: CommandInteraction) => {
    if (!interaction.guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    const session = getActiveSession(interaction.guildId);
    if (!session) {
      // An earlier stop left voice but could not close the session; retry it.
      // Recording has already stopped, so this only saves what was recorded.
      const unfinished = getUnfinishedShutdown(interaction.guildId);
      if (!unfinished) {
        await interaction.reply(privately("No recording is currently in progress."));
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        await unfinished.retry();
      } catch (error) {
        console.error(`[stop] could not finish shutdown in ${interaction.guildId}:`, error);
        await interaction.editReply(UNFINISHED_SHUTDOWN_REPLY);
        return;
      }
      const { recapNote } = await readStopped(unfinished.sessionId);
      await announce(interaction, `Libby has saved the previous recording. ${recapNote}`);
      return;
    }

    // Finalizing clips can take longer than Discord's 3-second window to reply.
    // The deferred reply is private so a failure stays private; a successful
    // stop is announced publicly.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const control = await checkRecordingControl(interaction.user.id, session.campaignId, "stop");
    if (!control.allowed) {
      await interaction.editReply(control.reply);
      return;
    }
    const duration = formatDuration(Date.now() - session.startedAt.getTime());
    try {
      await session.end();
    } catch (error) {
      console.error(`[stop] could not end session in ${interaction.guildId}:`, error);
      // The bot has left voice either way; the session waits for a retry.
      await interaction.editReply(UNFINISHED_SHUTDOWN_REPLY);
      return;
    }

    const { recapNote } = await readStopped(session.sessionId);
    await announce(interaction, `Recording stopped after ${duration}. ${recapNote}`);
  },
};
