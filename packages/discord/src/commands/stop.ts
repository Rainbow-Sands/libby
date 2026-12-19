import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type CommandInteraction,
} from "discord.js";
import { getActiveSession, getUnfinishedShutdown } from "../recording.ts";
import { announce, formatDuration, privately } from "./replies.ts";

const UNFINISHED_SHUTDOWN_REPLY =
  "Libby stopped recording but couldn't save the session yet. Run `/stop` again to retry; otherwise Libby will finish it the next time it restarts.";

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
      const retry = getUnfinishedShutdown(interaction.guildId);
      if (!retry) {
        await interaction.reply(privately("No recording is currently in progress."));
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        await retry();
      } catch (error) {
        console.error(`[stop] could not finish shutdown in ${interaction.guildId}:`, error);
        await interaction.editReply(UNFINISHED_SHUTDOWN_REPLY);
        return;
      }
      await announce(
        interaction,
        "The previous recording is now saved. The recap will be posted here when it's ready.",
      );
      return;
    }

    // Finalizing clips can take longer than Discord's 3-second window to reply.
    // The deferred reply is private so a failure stays private; a successful
    // stop is announced publicly.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const duration = formatDuration(Date.now() - session.startedAt.getTime());
    try {
      await session.end();
    } catch (error) {
      console.error(`[stop] could not end session in ${interaction.guildId}:`, error);
      // The bot has left voice either way; the session waits for a retry.
      await interaction.editReply(UNFINISHED_SHUTDOWN_REPLY);
      return;
    }

    await announce(
      interaction,
      `Recording stopped after ${duration}. The recap will be posted here when it's ready.`,
    );
  },
};
