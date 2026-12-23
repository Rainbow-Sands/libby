import type { ButtonInteraction } from "discord.js";
import { getActiveSession, getUnfinishedShutdowns, wasStartedHere } from "../recording.ts";
import {
  noticeIsLive,
  noticeTranscriptUrl,
  parseStopButtonId,
  stoppedNotice,
} from "../recording-notice.ts";
import { readStopped } from "./dm-access.ts";
import { requestStop, sayWhileWaiting, tryRecoveryNow } from "../pending-recovery.ts";
import { noteStopAsked } from "../stop-mark.ts";
import { checkStopControl } from "./recording-control.ts";
import { answerIfPossible, deferPrivately, formatDuration, privately } from "./replies.ts";
import {
  checkingReply,
  STILL_OPEN_NOTE,
  STILL_SAVING_REPLY,
  unfinishedShutdownReply,
  unknownRecordingReply,
} from "./stop.ts";

export const ALREADY_STOPPED_REPLY = "This recording has already stopped.";

// The parts of a button click the handler uses.
export type StopButtonInteraction = Pick<
  ButtonInteraction,
  "customId" | "guildId" | "user" | "message" | "reply" | "deferReply" | "editReply"
>;

// The recording notice's Stop recording button. It follows the same rule as
// /stop, and every answer to the person who clicked is private: the notice
// itself shows the table that the recording stopped.
export async function stopButton(interaction: StopButtonInteraction): Promise<void> {
  const sessionId = parseStopButtonId(interaction.customId);
  let session = interaction.guildId ? getActiveSession(interaction.guildId) : null;
  // Null until the reply is deferred, then whether Discord still takes one.
  let answerable: boolean | null = null;

  // After a restart, recovery may still be about to resume this recording, or
  // another process after the next one. One that a /start began in this process
  // has a notice only once it recorded, so without a session it has ended.
  const mayResume = sessionId !== null && !session && !wasStartedHere(sessionId);
  const noted =
    mayResume &&
    interaction.guildId !== null &&
    noteStopAsked(interaction.guildId, interaction.user.id, sessionId);
  let recovering = false;
  if (
    mayResume &&
    interaction.guildId &&
    requestStop(interaction.guildId, interaction.user.id, sessionId)
  ) {
    const trying = tryRecoveryNow(interaction.guildId);
    answerable = await deferPrivately(interaction);
    recovering = true;
    const tried = await sayWhileWaiting(trying, () =>
      answerIfPossible(answerable === true, () =>
        interaction.editReply(checkingReply(interaction.guildId!)),
      ),
    );
    session = getActiveSession(interaction.guildId);
    if (
      !session &&
      tried &&
      !tried.settled &&
      !tried.closed.some((closed) => closed.sessionId === sessionId)
    ) {
      const reply = tried.closing.includes(sessionId)
        ? STILL_SAVING_REPLY
        : unknownRecordingReply(noted);
      await answerIfPossible(answerable, () => interaction.editReply(reply));
      return;
    }
  }

  // A second click, or a click on the notice of an earlier recording.
  if (!sessionId || !session || session.sessionId !== sessionId) {
    if (answerable === null) await interaction.reply(privately(ALREADY_STOPPED_REPLY));
    else await answerIfPossible(answerable, () => interaction.editReply(ALREADY_STOPPED_REPLY));
    // While its shutdown is still finishing, that updates the notice itself. One
    // without an id may be about any session. A /start that failed has no notice.
    const unfinished = interaction.guildId ? getUnfinishedShutdowns(interaction.guildId) : [];
    const updatesNotice = unfinished.some(
      (finish) => !finish.failedStart && (finish.sessionId ?? sessionId) === sessionId,
    );
    if (!updatesNotice) {
      await repairNotice(interaction, sessionId);
    }
    return;
  }

  // Ending finalizes clips, which can take longer than Discord's 3 seconds.
  // A click that can't be answered any more still stops the recording.
  const checking = checkStopControl(interaction.user.id, session);
  answerable ??= await deferPrivately(interaction);
  const control = await checking;
  if (!control.allowed) {
    const reply = recovering ? `${STILL_OPEN_NOTE} ${control.reply}` : control.reply;
    await answerIfPossible(answerable, () => interaction.editReply(reply));
    return;
  }

  const duration = formatDuration(session.lastedMs());
  const ending = session.end();
  // Handled below; the reply in between must not leave it unhandled.
  ending.catch(() => undefined);
  await Promise.race([session.leftVoice, ending.catch(() => undefined)]);
  // The notice says what becomes of the recording (see session.ts).
  await answerIfPossible(answerable, () =>
    interaction.editReply(`Stopped. The session lasted ${duration}.`),
  );
  try {
    await ending;
  } catch (error) {
    console.error(`[stop button] could not end session ${sessionId}:`, error);
    const reply = unfinishedShutdownReply(interaction.guildId!, sessionId);
    await answerIfPossible(answerable, () => interaction.editReply(reply));
  }
}

// A notice that still offers the button after its recording ended (Libby
// couldn't edit it at the time) is closed now, without a length.
async function repairNotice(
  interaction: StopButtonInteraction,
  sessionId: string | null,
): Promise<void> {
  const message = interaction.message;
  const transcriptUrl = noticeTranscriptUrl(message);
  if (!sessionId || !transcriptUrl || !noticeIsLive(message)) return;
  try {
    const { waits, recapNote, noTranscript } = await readStopped(sessionId);
    await message.edit(
      stoppedNotice(message.embeds[0]?.toJSON(), {
        sessionId,
        transcriptUrl,
        noTranscript,
        note: waits ? recapNote : null,
      }),
    );
  } catch (error) {
    console.error(`[stop button] could not close the notice for session ${sessionId}:`, error);
  }
}
