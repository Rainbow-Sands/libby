import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type CommandInteraction,
} from "discord.js";
import { getActiveSession, getUnfinishedShutdown, type ShutdownResult } from "../recording.ts";
import { requestStop } from "../pending-recovery.ts";
import {
  announce,
  answerIfPossible,
  deferPrivately,
  formatDuration,
  privately,
} from "./replies.ts";
import {
  outcomeTold,
  readStopNote,
  SAVING_NOTE,
  stopNote,
  type StopOutcome,
} from "../stop-outcome.ts";
import { checkRecordingControl } from "./recording-control.ts";

export const UNFINISHED_SHUTDOWN_REPLY =
  "Libby stopped recording but couldn't save the session yet. She'll keep trying, or you can run `/stop` again to retry now.";
const STILL_SAVING_REPLY = "Recording has already stopped. Libby is still saving it.";

// The public message once a second /stop has seen an earlier one through.
async function closedMessage(outcome: StopOutcome, sessionId: string): Promise<string> {
  const { note } = await readStopNote(outcome, sessionId);
  if (outcome === "recap") return `Libby has saved the previous recording. ${note}`;
  return note
    ? `The previous recording has stopped. ${note}`
    : "The previous recording has stopped.";
}

// A reply that can't be sent or edited (Discord is down, or the interaction's
// 15 minutes are over) must never get in the way of stopping.
async function tryReply(action: string, reply: () => Promise<unknown>): Promise<void> {
  try {
    await reply();
  } catch (error) {
    console.error(`[stop] could not ${action}:`, error);
  }
}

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
      const retrying = retry(true);
      // Handled below; the reply in between must not leave it unhandled.
      retrying.catch(() => undefined);
      if (!retry.unsure) {
        await tryReply("say it is still saving", () => interaction.editReply(STILL_SAVING_REPLY));
      }
      let result: ShutdownResult;
      try {
        result = await retrying;
      } catch (error) {
        console.error(`[stop] could not finish shutdown in ${interaction.guildId}:`, error);
        await tryReply("say it could not save", () =>
          interaction.editReply(UNFINISHED_SHUTDOWN_REPLY),
        );
        return;
      }
      await tryReply("say how it went", async () => {
        if ("sessionId" in result) {
          await announce(interaction, await closedMessage(result.outcome, result.sessionId));
        } else {
          await interaction.editReply(
            result.outcome === "unlisted" ? UNKNOWN_RECORDING_REPLY : NOTHING_RECORDING_REPLY,
          );
        }
      });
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
    const stopped = `Recording stopped after ${duration}.`;
    const say = (note: string | null) => (note ? `${stopped} ${note}` : stopped);

    const ending = session.end();
    // Handled below; the message in between must not leave it unhandled.
    ending.catch(() => undefined);
    if (!answerable) {
      // The notice says how it went.
      await ending.catch((error: unknown) =>
        console.error(`[stop] could not end session in ${interaction.guildId}:`, error),
      );
      return;
    }
    await Promise.race([session.leftVoice, ending.catch(() => undefined)]);

    // Saving can take minutes when storage is slow. The table hears at once
    // that recording stopped, and the rest when it is known.
    let messageId: string | null = null;
    await tryReply("announce the stop", async () => {
      messageId = await announce(interaction, say(SAVING_NOTE));
    });
    // Returns whether the public message now says it.
    const edit = async (content: string): Promise<boolean> => {
      try {
        // Without a public message, the private copy carries the news.
        await interaction.editReply(messageId ? { message: messageId, content } : content);
        return messageId !== null;
      } catch (error) {
        console.error("[stop] could not edit the reply, trying the message itself:", error);
      }
      // An interaction can edit its messages for only 15 minutes.
      if (!messageId) return false;
      try {
        const channel = await interaction.client.channels.fetch(interaction.channelId);
        if (!channel?.isTextBased()) return false;
        await channel.messages.edit(messageId, content);
        return true;
      } catch (error) {
        console.error("[stop] could not edit the message:", error);
        return false;
      }
    };

    const tell = async (outcome: StopOutcome): Promise<void> => {
      const { note } = await readStopNote(outcome, session.sessionId);
      if (await edit(say(note))) await outcomeTold(session.sessionId, outcome);
    };

    // Uploads that hung may end long after the session closed.
    const tellLater = async (): Promise<void> => {
      const later = await session.settled;
      if (later) await tell(later);
    };

    let outcome: StopOutcome;
    try {
      outcome = await ending;
    } catch (error) {
      console.error(`[stop] could not end session in ${interaction.guildId}:`, error);
      // The bot has left voice either way; the session waits for a retry.
      await edit(say(stopNote("unclosed")));
      await tryReply("say how to retry", () =>
        interaction.followUp(privately(UNFINISHED_SHUTDOWN_REPLY)),
      );
      // Libby keeps trying; the message follows once she has closed it.
      void session.closed.then(tell).then(tellLater);
      return;
    }
    await tell(outcome);
    void tellLater();
  },
};
