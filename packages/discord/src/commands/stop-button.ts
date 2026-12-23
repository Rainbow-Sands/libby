import type { ButtonInteraction } from "discord.js";
import { getActiveSession, getUnfinishedShutdown } from "../recording.ts";
import {
  noticeIsLive,
  noticeTranscriptUrl,
  parseStopButtonId,
  stoppedNotice,
} from "../recording-notice.ts";
import { readStopped } from "./dm-access.ts";
import { requestStop, tryRecoveryNow } from "../pending-recovery.ts";
import { noteStopAsked } from "../stop-mark.ts";
import { checkRecordingControl } from "./recording-control.ts";
import { answerIfPossible, deferPrivately, formatDuration, privately } from "./replies.ts";
import { UNFINISHED_SHUTDOWN_REPLY, UNKNOWN_RECORDING_REPLY } from "./stop.ts";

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
  // another process after the next one.
  if (sessionId && !session && interaction.guildId) {
    noteStopAsked(interaction.guildId, interaction.user.id, sessionId);
  }
  if (
    sessionId &&
    !session &&
    interaction.guildId &&
    requestStop(interaction.guildId, interaction.user.id, sessionId)
  ) {
    answerable = await deferPrivately(interaction);
    const tried = await tryRecoveryNow(interaction.guildId);
    session = getActiveSession(interaction.guildId);
    if (!session && tried && !tried.settled) {
      await answerIfPossible(answerable, () => interaction.editReply(UNKNOWN_RECORDING_REPLY));
      return;
    }
  }

  // A second click, or a click on the notice of an earlier recording.
  if (!sessionId || !session || session.sessionId !== sessionId) {
    if (answerable === null) await interaction.reply(privately(ALREADY_STOPPED_REPLY));
    else await answerIfPossible(answerable, () => interaction.editReply(ALREADY_STOPPED_REPLY));
    // While a shutdown is still finishing, it updates the notice itself.
    const unfinished = interaction.guildId && getUnfinishedShutdown(interaction.guildId);
    // A /start that failed has no notice.
    if (!unfinished || unfinished.failedStart) {
      await repairNotice(interaction, sessionId);
    }
    return;
  }

  // Ending finalizes clips, which can take longer than Discord's 3 seconds.
  // A click that can't be answered any more still stops the recording.
  answerable ??= await deferPrivately(interaction);
  const control = await checkRecordingControl(interaction.user.id, session.campaignId, "stop");
  if (!control.allowed) {
    await answerIfPossible(answerable, () => interaction.editReply(control.reply));
    return;
  }

  const duration = formatDuration(Date.now() - session.startedAt.getTime());
  const ending = session.end();
  // Handled below; the reply in between must not leave it unhandled.
  ending.catch(() => undefined);
  await Promise.race([session.leftVoice, ending.catch(() => undefined)]);
  // The notice says what becomes of the recording (see session.ts).
  await answerIfPossible(answerable, () =>
    interaction.editReply(`Stopped. Libby recorded for ${duration}.`),
  );
  try {
    await ending;
  } catch (error) {
    console.error(`[stop button] could not end session ${sessionId}:`, error);
    await answerIfPossible(answerable, () => interaction.editReply(UNFINISHED_SHUTDOWN_REPLY));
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
