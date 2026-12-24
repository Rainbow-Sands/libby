import {
  DiscordAPIError,
  InteractionContextType,
  RESTJSONErrorCodes,
  SlashCommandBuilder,
  type CommandInteraction,
} from "discord.js";
import {
  getActiveSession,
  getUnfinishedShutdown,
  type RecordingSession,
  type ShutdownResult,
  wasStartedHere,
} from "../recording.ts";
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
  sessionPageUrl,
} from "./replies.ts";
import { noteStopAsked } from "../stop-mark.ts";
import { startsUnderWay } from "../start-attempt.ts";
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
  guildId: string,
  tried: TriedRecovery | null,
  noted: boolean,
): Promise<void> {
  const [first, ...others] = tried?.closed ?? [];
  const say = (reply: string) => interaction.editReply(unlessNewer(guildId, reply));
  if (tried?.closing.length) await say(STILL_SAVING_REPLY);
  // Once she has closed one, it is said even if something else is left to do.
  else if (!first && tried && !tried.settled) await say(unknownRecordingReply(noted));
  else if (!first) await say(NOTHING_RECORDING_REPLY);
  // Several at once: no one of them stands for the others.
  else
    await announceClosed(
      interaction,
      first.sessionId,
      await closedMessage(others.length ? "unknown" : first.outcome, first.sessionId),
    );
}

// A public message that a recording stopped. Several /stop commands may be about
// the same recording: the first posts it, and the others are answered privately.
interface Announcement {
  // Settles once Discord took it, with null when it didn't: then the next posts.
  posted: Promise<PublicMessage | null>;
  // The same as far as it is known by now.
  message: PublicMessage | null;
  // What the others are told, with where the message is once it is there. Nobody
  // updates that, so it has to stay true.
  privateText: (url: string | null) => string;
}
interface PublicMessage {
  id: string;
  url: string;
}
// By session, since a new recording can begin while the last one is being saved.
export const announced = new Map<string, Announcement>();

// Posts the message, or answers privately where somebody else's is. When that
// one fails, the next to wait for it posts. Returns the message if this posted
// it, "told" if another did, and null if Discord takes none.
async function announceOnce(
  interaction: CommandInteraction,
  sessionId: string,
  message: string,
  privateText: Announcement["privateText"],
): Promise<PublicMessage | "told" | null> {
  for (;;) {
    const earlier = announced.get(sessionId);
    if (!earlier) break;
    if (await answerWhereItIs(interaction, earlier)) return "told";
  }
  const announcement: Announcement = {
    posted: postPublicly(interaction, message, privateText(null)).then((posted) => {
      announcement.message = posted;
      // Before anyone who waits goes on.
      if (!posted) announced.delete(sessionId);
      return posted;
    }),
    message: null,
    privateText,
  };
  announced.set(sessionId, announcement);
  return announcement.posted;
}

// Says privately at once what is true already, and where everyone is told as
// soon as that is known. Returns whether everyone is. Never rejects.
async function answerWhereItIs(
  interaction: CommandInteraction,
  { posted, message, privateText }: Announcement,
): Promise<boolean> {
  const say = (url: string | null) =>
    tryReply("say it privately", () => interaction.editReply(privateText(url)));
  if (!message) await say(null);
  message ??= await posted;
  if (message) await say(message.url);
  return message !== null;
}

// Never rejects.
async function postPublicly(
  interaction: CommandInteraction,
  message: string,
  privateCopy: string,
): Promise<PublicMessage | null> {
  try {
    const id = await announce(interaction, message, privateCopy);
    if (id === null) return null;
    const { guildId, channelId } = interaction;
    return { id, url: `https://discord.com/channels/${guildId}/${channelId}/${id}` };
  } catch (error) {
    console.error("[stop] could not tell everyone:", error);
    return null;
  }
}

// What became of a recording that had stopped already. That is final, so whoever
// else asked for it is told the same.
async function announceClosed(
  interaction: CommandInteraction,
  sessionId: string,
  message: string,
): Promise<void> {
  await announceOnce(interaction, sessionId, message, () => message);
}

// For whoever stops a recording that everyone is told about in another message.
function stoppedText(stopped: string, campaignId: string, sessionId: string) {
  // The page shows a session from its start.
  const page = process.env.WEB_URL && sessionPageUrl(process.env.WEB_URL, campaignId, sessionId);
  return (url: string | null): string => {
    if (url) return `${stopped} Libby posts what happens next here: ${url}`;
    return page ? `${stopped} You can follow it here: <${page}>` : stopped;
  };
}

function isGone(error: unknown): boolean {
  return error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMessage;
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

export const ENDED_START_REPLY =
  "Libby wasn't recording yet, and now she won't start. Nothing was recorded.";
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

// A /stop run while nothing recorded was meant for a recording from before the
// restart, which recovery may have resumed meanwhile. It must never end one that
// a /start began since: nobody asked for that.
function resumedSession(guildId: string): RecordingSession | null {
  const session = getActiveSession(guildId);
  return session && !wasStartedHere(session.sessionId) ? session : null;
}

// Instead of saying that nothing is recorded, when a new recording began while
// someone waited for the answer.
const NEWER_RECORDING_REPLY =
  "There's no earlier recording left to stop, but a new one has started since. If you meant the new one, use `/stop` again.";
// Another /stop would end the new recording rather than retry.
const UNSAVED_BESIDE_NEWER_REPLY =
  "Libby couldn't save the earlier recording yet, but she'll keep trying. A new recording has started since. If you meant the new one, use `/stop` again.";

// The same while Libby isn't in voice yet for the new one, which a /stop ends too.
const NEWER_STARTING_REPLY =
  "There's no earlier recording left to stop, but a new one is starting. If you meant the new one, use `/stop` again.";
const UNSAVED_BESIDE_STARTING_REPLY =
  "Libby couldn't save the earlier recording yet, but she'll keep trying. A new recording is starting. If you meant the new one, use `/stop` again.";

// The session that a /start began, other than this one.
function newerSession(guildId: string, sessionId?: string): RecordingSession | null {
  const live = getActiveSession(guildId);
  return live && live.sessionId !== sessionId && wasStartedHere(live.sessionId) ? live : null;
}

function unlessNewer(guildId: string, reply: string): string {
  const newer = newerSession(guildId);
  if (!newer) return reply;
  return newer.inVoice ? NEWER_RECORDING_REPLY : NEWER_STARTING_REPLY;
}

export const checkingReply = (guildId: string) => unlessNewer(guildId, CHECKING_REPLY);

// For a recording that has ended but couldn't be saved. `endedId` is its session
// when that was still recording.
export function unfinishedShutdownReply(guildId: string, endedId?: string): string {
  const newer = newerSession(guildId, endedId);
  if (!newer) return UNFINISHED_SHUTDOWN_REPLY;
  return newer.inVoice ? UNSAVED_BESIDE_NEWER_REPLY : UNSAVED_BESIDE_STARTING_REPLY;
}

export const stop = {
  data: new SlashCommandBuilder()
    .setName("stop")
    .setDescription("Stop recording and start transcription")
    .setContexts(InteractionContextType.Guild),
  handler: async (interaction: CommandInteraction) => {
    const { guildId } = interaction;
    if (!guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    let session = getActiveSession(guildId);
    // One given before this must not record after it, whatever records now.
    const starts = startsUnderWay(guildId);
    const asked = Promise.all(starts.map((start) => start.stop(interaction.user.id)));
    // A session recovery still has to get to must not be resumed after this.
    const recovering = !session && requestStop(guildId, interaction.user.id);
    // Both taken now: they may finish while the reply is being deferred, and
    // still say how the session ended after that.
    const unfinished = getUnfinishedShutdown(guildId);
    const trying = recovering
      ? tryRecoveryNow(guildId, { tellsAll: !unfinished && !starts.length })
      : null;
    if (!session && !recovering && !unfinished && !starts.length) {
      await interaction.reply(privately(NOTHING_RECORDING_REPLY));
      return;
    }
    // Nor after another restart.
    const noted = !session && noteStopAsked(guildId, interaction.user.id);

    // Finalizing clips can take longer than Discord's 3-second window to reply.
    // The deferred reply is private, so whatever is refused or fails stays
    // private; what happened to the recording is told publicly. A /stop that
    // can't be answered any more still stops: the notice then says that the
    // recording ended.
    const checking = session && checkStopControl(interaction.user.id, session);
    const answerable = await deferPrivately(interaction);
    const sayChecking = () =>
      answerIfPossible(answerable, () => interaction.editReply(checkingReply(guildId)));

    // With a recording to stop, that is what the answer is about.
    if (!session && starts.length) {
      const results = await (recovering ? sayWhileWaiting(asked, sayChecking) : asked);
      // Whoever may not stop it by what that /start read is checked again below.
      session = results.find((result) => result !== null && result !== "stopped") ?? null;
      if (!session && results.includes("stopped")) {
        await tryReply("say that nothing will be recorded", () =>
          interaction.editReply(ENDED_START_REPLY),
        );
        return;
      }
    }

    let resumed = false;
    // With a shutdown to retry as well, that is what the answer is about.
    if (!session && trying && !unfinished) {
      const tried = await sayWhileWaiting(trying, sayChecking);
      // Resumed all the same: the person asking may not stop it, which they
      // are told below.
      session = resumedSession(guildId);
      resumed = session !== null;
      if (!session && !getUnfinishedShutdown(guildId)) {
        await tryReply("say how recovery went", () =>
          tellRecovered(interaction, guildId, tried, noted),
        );
        return;
      }
    }

    if (!session) {
      // An earlier stop left voice but could not close the session; retry it.
      // Recording has already stopped, so this only saves what was recorded.
      const retry = unfinished ?? getUnfinishedShutdown(guildId);
      if (!retry) {
        await tryReply("say nothing is recording", () =>
          interaction.editReply(unlessNewer(guildId, NOTHING_RECORDING_REPLY)),
        );
        return;
      }
      const retrying = retry(true);
      // Handled below; the reply in between must not leave it unhandled.
      retrying.catch(() => undefined);
      // Someone's /stop a moment ago, which everyone is being told about.
      const announcement = retry.sessionId && announced.get(retry.sessionId);
      const told = announcement ? await answerWhereItIs(interaction, announcement) : false;
      // Whoever was told something true already keeps that.
      if (!announcement && !retry.unsure) {
        await tryReply("say it is still saving", () =>
          interaction.editReply(unlessNewer(guildId, STILL_SAVING_REPLY)),
        );
      }
      let result: ShutdownResult;
      try {
        // Otherwise it was said that she is still saving.
        result = await (retry.unsure ? sayWhileWaiting(retrying, sayChecking) : retrying);
      } catch (error) {
        console.error(`[stop] could not finish shutdown in ${guildId}:`, error);
        await tryReply("say it could not save", () =>
          announcement
            ? interaction.followUp(privately(unfinishedShutdownReply(guildId)))
            : interaction.editReply(unfinishedShutdownReply(guildId)),
        );
        return;
      }
      // The message that everyone was told in says how it went.
      if (told) return;
      await tryReply("say how it went", async () => {
        if ("sessionId" in result) {
          const message = await closedMessage(result.outcome, result.sessionId);
          await announceClosed(interaction, result.sessionId, message);
        } else {
          await interaction.editReply(
            unlessNewer(
              guildId,
              recovering || result.outcome === "unlisted"
                ? unknownRecordingReply(noted)
                : NOTHING_RECORDING_REPLY,
            ),
          );
        }
      });
      return;
    }

    const control = await (checking ?? checkStopControl(interaction.user.id, session));
    if (!control.allowed) {
      const reply = resumed ? `${STILL_OPEN_NOTE} ${control.reply}` : control.reply;
      await answerIfPossible(answerable, () => interaction.editReply(reply));
      return;
    }
    if (!session.inVoice) {
      // Whoever ran /start is told too, by /start itself.
      session
        .end()
        .catch((error: unknown) =>
          console.error(`[stop] could not close a session that never began:`, error),
        );
      await answerIfPossible(answerable, () => interaction.editReply(ENDED_START_REPLY));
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
        console.error(`[stop] could not end session in ${guildId}:`, error),
      );
      return;
    }
    await Promise.race([session.leftVoice, ending.catch(() => undefined)]);

    // Saving can take minutes when storage is slow. The table hears at once
    // that recording stopped, and the rest when it is known.
    const privateText = stoppedText(stopped, session.campaignId, session.sessionId);
    let posted: Awaited<ReturnType<typeof announceOnce>> = null;
    if (session.stopTold()) {
      await tryReply("say that it stopped", () => interaction.editReply(privateText(null)));
    } else {
      posted = await announceOnce(interaction, session.sessionId, say(SAVING_NOTE), privateText);
    }
    // Returns whether the public message now says it.
    const edit = async (content: string): Promise<boolean> => {
      // The /stop that posted it does this.
      if (posted === "told") return false;
      const messageId = posted?.id;
      try {
        // Without a public message, the private copy carries the news.
        await interaction.editReply(messageId ? { message: messageId, content } : content);
        return messageId !== undefined;
      } catch (error) {
        console.error("[stop] could not edit the reply, trying the message itself:", error);
      }
      // An interaction can edit its messages for only 15 minutes.
      if (!messageId) return false;
      try {
        const channel = await interaction.client.channels.fetch(interaction.channelId);
        if (channel?.isTextBased()) {
          await channel.messages.edit(messageId, content);
          return true;
        }
      } catch (error) {
        console.error("[stop] could not edit the message:", error);
        // It is gone, so a /stop that tries again tells everyone anew.
        if (isGone(error)) announced.delete(session.sessionId);
      }
      return false;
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
      console.error(`[stop] could not end session in ${guildId}:`, error);
      // The bot has left voice either way; the session waits for a retry.
      // That won't stay true, and a private copy can't be edited for long.
      if (posted) await edit(say(stopNote("unclosed")));
      await tryReply("say how to retry", () =>
        interaction.followUp(privately(unfinishedShutdownReply(guildId, session.sessionId))),
      );
      // Libby keeps trying; the message follows once she has closed it.
      void session.closed.then(tell).then(tellLater);
      return;
    }
    await tell(outcome);
    void tellLater();
  },
};
