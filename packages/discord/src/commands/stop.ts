import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type CommandInteraction,
} from "discord.js";
import { readStopped } from "./dm-access.ts";
import { getActiveSession, getUnfinishedShutdown, type ShutdownResult } from "../recording.ts";
import { requestStop } from "../pending-recovery.ts";
import {
  announce,
  answerIfPossible,
  deferPrivately,
  formatDuration,
  privately,
} from "./replies.ts";
import { checkRecordingControl } from "./recording-control.ts";

export const UNFINISHED_SHUTDOWN_REPLY =
  "Libby stopped recording but couldn't save the session yet. She'll keep trying, or you can run `/stop` again to retry now.";

const FAILED_MESSAGE =
  "The previous recording has stopped. Libby couldn't transcribe this session and is looking into it.";
const NOTHING_RECORDING_REPLY = "No recording is currently in progress.";
// Recovery hasn't got to the server's earlier recordings yet, and could still
// resume one.
export const UNKNOWN_RECORDING_REPLY =
  "Libby isn't recording right now. She can't check yet whether an earlier recording is still open, but will keep trying. If she starts recording again, use `/stop` again.";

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
      const retry = getUnfinishedShutdown(interaction.guildId);
      // A session recovery still has to get to must not be resumed after this.
      const recovering = requestStop(interaction.guildId, interaction.user.id);
      if (!retry) {
        await interaction.reply(
          privately(recovering ? UNKNOWN_RECORDING_REPLY : NOTHING_RECORDING_REPLY),
        );
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      let result: ShutdownResult;
      try {
        result = await retry(true);
      } catch (error) {
        console.error(`[stop] could not finish shutdown in ${interaction.guildId}:`, error);
        await interaction.editReply(UNFINISHED_SHUTDOWN_REPLY);
        return;
      }
      if (result.did === "closed") {
        const { recapNote } = await readStopped(result.sessionId);
        await announce(interaction, `Libby has saved the previous recording. ${recapNote}`);
      } else if (result.did === "failed") await announce(interaction, FAILED_MESSAGE);
      else {
        await interaction.editReply(
          result.did === "unknown" ? UNKNOWN_RECORDING_REPLY : NOTHING_RECORDING_REPLY,
        );
      }
      return;
    }

    // Finalizing clips can take longer than Discord's 3-second window to reply.
    // The deferred reply is private so a failure stays private; a successful
    // stop is announced publicly. A /stop that can't be answered any more still
    // stops: the notice then says that the recording ended.
    const answerable = await deferPrivately(interaction);
    const control = await checkRecordingControl(interaction.user.id, session.campaignId, "stop");
    if (!control.allowed) {
      await answerIfPossible(answerable, () => interaction.editReply(control.reply));
      return;
    }
    const duration = formatDuration(Date.now() - session.startedAt.getTime());
    try {
      await session.end();
    } catch (error) {
      console.error(`[stop] could not end session in ${interaction.guildId}:`, error);
      // The bot has left voice either way; the session waits for a retry.
      await answerIfPossible(answerable, () => interaction.editReply(UNFINISHED_SHUTDOWN_REPLY));
      return;
    }

    await answerIfPossible(answerable, async () => {
      const { recapNote } = await readStopped(session.sessionId);
      await announce(interaction, `Recording stopped after ${duration}. ${recapNote}`);
    });
  },
};
