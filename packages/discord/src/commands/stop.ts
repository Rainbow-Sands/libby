import { InteractionContextType, SlashCommandBuilder, type CommandInteraction } from "discord.js";
import { getActiveSession, getUnfinishedShutdown, type ShutdownResult } from "../recording.ts";
import {
  requestStop,
  sayWhileWaiting,
  tryRecoveryNow,
  type TriedRecovery,
} from "../pending-recovery.ts";
import {
  announce,
  answerIfPossible,
  deferPrivately,
  formatDuration,
  privately,
} from "./replies.ts";
import { noteStopAsked } from "../stop-mark.ts";
import {
  outcomeTold,
  readStopNote,
  SAVING_NOTE,
  stopNote,
  type StopOutcome,
} from "../stop-outcome.ts";
import { checkStopControl } from "./recording-control.ts";

export const UNFINISHED_SHUTDOWN_REPLY =
  "Libby stopped recording but couldn't save the session yet. She'll keep trying, or you can run `/stop` again to retry now.";
export const STILL_SAVING_REPLY = "Recording has already stopped. Libby is still saving it.";

// The public message once a second /stop has seen an earlier one through.
async function closedMessage(outcome: StopOutcome, sessionId: string): Promise<string> {
  const { note } = await readStopNote(outcome, sessionId);
  if (outcome === "recap") return `Libby has saved the previous recording. ${note}`;
  return note
    ? `The previous recording has stopped. ${note}`
    : "The previous recording has stopped.";
}

// What /stop answers when recovery had the server's earlier recording in hand.
async function tellRecovered(
  interaction: CommandInteraction,
  tried: TriedRecovery | null,
  noted: boolean,
): Promise<void> {
  const [first, ...others] = tried?.closed ?? [];
  if (tried?.closing) await interaction.editReply(STILL_SAVING_REPLY);
  // Once she has closed one, it is said even if something else is left to do.
  else if (!first && tried && !tried.settled)
    await interaction.editReply(unknownRecordingReply(noted));
  else if (!first) await interaction.editReply(NOTHING_RECORDING_REPLY);
  // Several at once: no one of them stands for the others.
  else
    await announceOnce(
      first,
      interaction,
      await closedMessage(others.length ? "unknown" : first.outcome, first.sessionId),
    );
}

// What everyone has been told. Several /stop commands may wait for the same.
const announced = new WeakSet<object>();

// Tells everyone what became of a recording. Whoever else asked meanwhile is
// told privately. Returns the id of the public message, if this posted one.
async function announceOnce(
  result: object,
  interaction: CommandInteraction,
  message: string,
): Promise<string | null> {
  if (announced.has(result)) {
    await interaction.editReply(message);
    return null;
  }
  announced.add(result);
  let posted: string | null = null;
  try {
    posted = await announce(interaction, message);
    return posted;
  } finally {
    // The next may still get through.
    if (posted === null) announced.delete(result);
  }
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
// Said when the database takes long, until it is known.
export const CHECKING_REPLY =
  "Libby isn't recording right now. She's checking whether an earlier recording is still open, and will say here what she finds.";
// Recovery hasn't got to the server's earlier recordings yet, and could still
// resume one, but not for someone who may stop it. Promises to remember the
// request only when a restart wouldn't forget it.
export function unknownRecordingReply(noted: boolean): string {
  const unknown =
    "Libby isn't recording right now. She can't check yet whether an earlier recording is still open, but will keep trying.";
  return noted
    ? `${unknown} She'll remember that you asked. If there is one and you're allowed to stop it, she'll end it as soon as she can check.`
    : `${unknown} If she starts recording again, use \`/stop\` again.`;
}
// Before why, for someone who may not stop the recording that recovery resumed.
export const STILL_OPEN_NOTE = "Libby found the earlier recording still open and hasn't ended it.";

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

    let session = getActiveSession(interaction.guildId);
    // A session recovery still has to get to must not be resumed after this.
    const recovering = !session && requestStop(interaction.guildId, interaction.user.id);
    // Both taken now: they may finish while the reply is being deferred, and
    // still say how the session ended after that.
    const unfinished = getUnfinishedShutdown(interaction.guildId);
    const trying = recovering
      ? tryRecoveryNow(interaction.guildId, { tellsAll: !unfinished })
      : null;
    if (!session && !recovering && !unfinished) {
      await interaction.reply(privately(NOTHING_RECORDING_REPLY));
      return;
    }
    // Nor after another restart.
    const noted = !session && noteStopAsked(interaction.guildId, interaction.user.id);

    // Finalizing clips can take longer than Discord's 3-second window to reply.
    // The deferred reply is private, so whatever is refused or fails stays
    // private; what happened to the recording is told publicly. A /stop that
    // can't be answered any more still stops: the notice then says that the
    // recording ended.
    const checking = session && checkStopControl(interaction.user.id, session);
    const answerable = await deferPrivately(interaction);
    const sayChecking = () =>
      answerIfPossible(answerable, () => interaction.editReply(CHECKING_REPLY));

    // With a shutdown to retry as well, that is what the answer is about.
    if (trying && !unfinished) {
      const tried = await sayWhileWaiting(trying, sayChecking);
      // Resumed all the same: the person asking may not stop it, which they
      // are told below.
      session = getActiveSession(interaction.guildId);
      if (!session && !getUnfinishedShutdown(interaction.guildId)) {
        await tryReply("say how recovery went", () => tellRecovered(interaction, tried, noted));
        return;
      }
    }

    if (!session) {
      // An earlier stop left voice but could not close the session; retry it.
      // Recording has already stopped, so this only saves what was recorded.
      const retry = unfinished ?? getUnfinishedShutdown(interaction.guildId);
      if (!retry) {
        await tryReply("say nothing is recording", () =>
          interaction.editReply(NOTHING_RECORDING_REPLY),
        );
        return;
      }
      const retrying = retry(true);
      // Handled below; the reply in between must not leave it unhandled.
      retrying.catch(() => undefined);
      if (!retry.unsure) {
        await tryReply("say it is still saving", () => interaction.editReply(STILL_SAVING_REPLY));
      }
      let result: ShutdownResult;
      try {
        // Otherwise it was said that she is still saving.
        result = await (retry.unsure ? sayWhileWaiting(retrying, sayChecking) : retrying);
      } catch (error) {
        console.error(`[stop] could not finish shutdown in ${interaction.guildId}:`, error);
        await tryReply("say it could not save", () =>
          interaction.editReply(UNFINISHED_SHUTDOWN_REPLY),
        );
        return;
      }
      await tryReply("say how it went", async () => {
        if ("sessionId" in result) {
          const message = await closedMessage(result.outcome, result.sessionId);
          await announceOnce(result, interaction, message);
        } else {
          await interaction.editReply(
            recovering || result.outcome === "unlisted"
              ? unknownRecordingReply(noted)
              : NOTHING_RECORDING_REPLY,
          );
        }
      });
      return;
    }

    const control = await (checking ?? checkStopControl(interaction.user.id, session));
    if (!control.allowed) {
      const reply = recovering ? `${STILL_OPEN_NOTE} ${control.reply}` : control.reply;
      await answerIfPossible(answerable, () => interaction.editReply(reply));
      return;
    }
    const duration = formatDuration(session.lastedMs());
    const stopped = `Recording stopped. The session lasted ${duration}.`;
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
      if (session.stopTold()) await interaction.editReply(say(SAVING_NOTE));
      else messageId = await announceOnce(session, interaction, say(SAVING_NOTE));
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
