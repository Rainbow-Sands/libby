import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type VoiceBasedChannel,
} from "discord.js";
import { getCampaignsForGuild } from "@rainbot/db";
import { StartAttempt, StartEndedError, type StartEnd } from "../start-attempt.ts";
import { openRecording } from "../open-recording.ts";
import { tryResumeNow } from "../pending-recovery.ts";
import { getActiveSession, noteStartedHere, type RecordingSession } from "../recording.ts";
import { attachRecordingSession } from "../session.ts";
import { campaignAutocomplete } from "./autocomplete.ts";
import { pickCampaign } from "./pick-campaign.ts";
import { privately } from "./replies.ts";
import { allows, checkRecordingControl } from "./recording-control.ts";
import { recordingNotice, startedReply } from "../recording-notice.ts";
import { postStartNotice } from "../start-notice.ts";
import { WEB_URL } from "../env.ts";
import { readStartNote } from "./dm-access.ts";
import {
  closeFailedStart,
  forgetFailedStart,
  noteFailedStart,
  retryFailedStarts,
} from "../failed-start.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { recordingsDir } from "../recordings-dir.ts";
import { nameRecordingsDisk } from "../clip-folder.ts";

const ALREADY_RECORDING_REPLY =
  "A recording has already started in this server. To record something else, use `/stop` first.";

export const WAITING_REPLY =
  "Libby can't reach her records right now, so she isn't recording yet. She'll keep trying for 2 minutes, and will post here once she's recording.";
export const ENDED_REPLIES: Record<StartEnd, string> = {
  away: "Libby still can't reach her records, so she has stopped trying. Nothing was recorded. Please try `/start` again in a few minutes.",
  stopped: "Someone used `/stop`, so Libby didn't start recording. Nothing was recorded.",
  empty: "Everyone left the voice channel, so Libby didn't start recording. Nothing was recorded.",
  // While she waits, she can only be there from before a restart, or because of
  // another /start that recorded first.
  removed:
    "Libby was disconnected from the voice channel, so she didn't start recording. Nothing was recorded.",
  gone: "Libby is no longer in this server, so she didn't start recording. Nothing was recorded.",
};

// Names the session's directory too, so two at the same moment must differ.
let lastSessionId = 0;
function newSessionId(): string {
  lastSessionId = Math.max(Date.now(), lastSessionId + 1);
  return lastSessionId.toString();
}

interface Started {
  campaignId: string;
  campaignName: string;
  sessionId: string;
  runId: string;
  startedAt: Date;
  // As it was when recording began: it may have ended since.
  session: RecordingSession | null;
}

// Gets Libby to record, or says why she won't. While the database is away it
// tries again for a while.
async function startRecording(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  voiceChannel: VoiceBasedChannel,
  attempt: StartAttempt,
): Promise<Started | { reply: string }> {
  // Made here, so that both ids are known when the reply to the insert is lost,
  // and the same for every try.
  const sessionId = newSessionId();
  const runId = randomUUID();
  const sessionDir = path.join(recordingsDir(), guildId, sessionId);
  noteStartedHere(sessionId);
  const failure = { guildId, sessionId, runId, sessionDir };
  let mayBeOpen = false;
  let started: Started | null = null;

  const tryOnce = async (): Promise<Started | { reply: string }> => {
    // A recording from before a restart may still be waiting to be resumed: that
    // comes first, and no later than now.
    await tryResumeNow(guildId);
    if (getActiveSession(guildId)) return { reply: ALREADY_RECORDING_REPLY };
    return attempt.asking(open);
  };

  const open = async (): Promise<Started | { reply: string }> => {
    // Any other session is only being saved, which goes on in the background.
    retryFailedStarts(guildId);

    const picked = pickCampaign(
      await getCampaignsForGuild(guildId),
      interaction.options.getString("campaign"),
    );
    if ("reply" in picked) return picked;
    const campaignId = picked.campaign.id;
    const control = await checkRecordingControl(interaction.user.id, campaignId, "start");
    if (!control.allowed) return control;
    const { record } = control;
    const { campaignName } = record;
    attempt.allow((userId) => allows(record, userId));

    attempt.check();
    const wasUnsure = mayBeOpen;
    mayBeOpen = true;
    // From here on the session may be saved without Libby knowing. Should she
    // restart before she records, recovery must not begin to.
    noteFailedStart(failure);
    const opened = await openRecording(
      interaction.client,
      {
        id: sessionId,
        runId,
        guildId,
        channelId: voiceChannel.id,
        notificationChannelId: interaction.channelId,
        campaignId,
        sessionDir,
        recordingsDisk: nameRecordingsDisk(recordingsDir()),
      },
      () => {
        attempt.check();
        // First, as it takes the session's directory along while that is empty.
        forgetFailedStart(sessionDir);
        const startedAt = new Date();
        attachRecordingSession(
          interaction.client,
          voiceChannel,
          guildId,
          voiceChannel.id,
          sessionId,
          runId,
          sessionDir,
          campaignId,
          null,
          startedAt,
          record,
        );
        // Looked up now: it may have ended by the time the notice is posted.
        const session = getActiveSession(guildId);
        attempt.close(session);
        started = { campaignId, campaignName, sessionId, runId, startedAt, session };
      },
    );
    if (opened && started) return started;
    // Someone else's /start was first, and this try wrote nothing.
    mayBeOpen = wasUnsure;
    if (!mayBeOpen) forgetFailedStart(sessionDir);
    return { reply: ALREADY_RECORDING_REPLY };
  };

  try {
    return await attempt.whenReachable(tryOnce);
  } finally {
    // The session may be open with nothing recording it, also when the answer to
    // an earlier try was lost. This doesn't wait: the database may be down.
    if (mayBeOpen && !started) closeFailedStart(failure);
  }
}

// Says why Libby didn't record: in a new message when she had said that she
// waits, since an edit is easily missed. When that couldn't be posted, Discord
// puts the new message in its place. Never rejects.
async function sayEnded(
  interaction: ChatInputCommandInteraction,
  { waited, waitingPosted }: { waited: boolean; waitingPosted: boolean },
  reply: string,
): Promise<void> {
  const send = () =>
    waited ? interaction.followUp(privately(reply)) : interaction.editReply(reply);
  try {
    await send().catch((error: unknown) => {
      console.error("[start] could not say that nothing was recorded, trying once more:", error);
      return send();
    });
  } catch (error) {
    console.error("[start] could not say that nothing was recorded:", error);
    return;
  }
  // It says that Libby keeps trying.
  if (waitingPosted) await interaction.deleteReply().catch(() => undefined);
}

export const start = {
  data: new SlashCommandBuilder()
    .setName("start")
    .setDescription("Join your voice channel and start recording")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) =>
      option
        .setName("campaign")
        .setDescription("Which campaign to record. Not needed if this server has only one")
        .setRequired(false)
        .setAutocomplete(true),
    ),
  autocomplete: campaignAutocomplete,
  handler: async (interaction: ChatInputCommandInteraction) => {
    if (!interaction.guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    const { guildId, guild } = interaction;
    const channelId = guild?.voiceStates.cache.get(interaction.user.id)?.channelId;
    const voiceChannel = channelId
      ? (guild?.channels.cache.get(channelId) as VoiceBasedChannel | undefined)
      : undefined;
    if (!guild || !channelId || !voiceChannel) {
      let reply = "Libby couldn't find your voice channel. Rejoin it and try `/start` again.";
      if (!guild) reply = "This command only works in a server Libby has joined.";
      else if (!channelId) reply = "You must be in a voice channel to use this command.";
      await interaction.reply(privately(reply));
      return;
    }

    let waitingPosted = false;
    const attempt = new StartAttempt(interaction.client, voiceChannel, async () => {
      try {
        await interaction.editReply(WAITING_REPLY);
        waitingPosted = true;
      } catch (error) {
        console.error("[start] could not say that it waits:", error);
      }
    });
    let started: Started | { reply: string };
    try {
      // Acknowledge before any database work: Discord drops an interaction that
      // isn't answered within 3 seconds. The deferred reply is private so the
      // validation errors below stay private; success is announced publicly.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      started = await startRecording(interaction, guildId, voiceChannel, attempt);
    } catch (error) {
      if (!(error instanceof StartEndedError)) throw error;
      console.log(`[start] not recording in ${guildId}: ${error.reason}`);
      const { waited } = attempt;
      await sayEnded(interaction, { waited, waitingPosted }, ENDED_REPLIES[error.reason]);
      return;
    } finally {
      attempt.close();
    }
    if ("reply" in started) {
      // It may name campaigns, whose names can hold a mention.
      await interaction.editReply({ content: started.reply, allowedMentions: { parse: [] } });
      return;
    }
    const { campaignId, campaignName, sessionId, runId, startedAt, session } = started;

    // Read only now that Libby is recording: billing never refuses or delays a
    // recording, it only adds a line about the recap.
    const { note, waits } = await readStartNote(campaignId);
    const input = {
      campaignId,
      campaignName,
      sessionId,
      voiceChannelId: channelId,
      startedBy: interaction.user.id,
      startedAt,
      webUrl: WEB_URL,
      note,
      waits,
    };
    const posted = {
      guildId,
      sessionId,
      runId,
      channelId: interaction.channelId,
      voiceChannelId: channelId,
      session,
    };
    await postStartNotice(interaction, recordingNotice(input), posted, startedReply(input));
  },
};
