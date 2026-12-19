import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type CommandInteraction,
} from "discord.js";
import { getActiveSession } from "../recording.ts";
import { announce, formatDuration, privately } from "./replies.ts";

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
      await interaction.reply(privately("No recording is currently in progress."));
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
      await interaction.editReply(
        "Something went wrong while stopping the recording. Libby will finish it the next time it restarts.",
      );
      return;
    }

    await announce(
      interaction,
      `Recording stopped after ${duration}. The recap will be posted here when it's ready.`,
    );
  },
};
