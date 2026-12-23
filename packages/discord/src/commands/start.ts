import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type VoiceBasedChannel,
} from "discord.js";
import { getCampaignsForGuild } from "@rainbot/db";
import { openRecording } from "../open-recording.ts";
import { tryResumeNow } from "../pending-recovery.ts";
import { getActiveSession, noteStartedHere, type RecordingSession } from "../recording.ts";
import { attachRecordingSession } from "../session.ts";
import { NO_CAMPAIGN_REPLY, NO_CAMPAIGN_VALUE, campaignAutocomplete } from "./autocomplete.ts";
import { privately } from "./replies.ts";
import { allows, checkRecordingControl } from "./recording-control.ts";
import { StartStoppedError, StartUnderWay } from "../start-under-way.ts";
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

const STOPPED_REPLY =
  "Someone used `/stop`, so Libby didn't start recording. Nothing was recorded.";
const ALREADY_RECORDING_REPLY =
  "A recording has already started in this server. To record something else, use `/stop` first.";

// Names the session's directory too, so two at the same moment must differ.
let lastSessionId = 0;
function newSessionId(): string {
  lastSessionId = Math.max(Date.now(), lastSessionId + 1);
  return lastSessionId.toString();
}

export const start = {
  data: new SlashCommandBuilder()
    .setName("start")
    .setDescription("Join your voice channel and start recording")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) =>
      option
        .setName("campaign")
        .setDescription("Which campaign this session belongs to")
        .setRequired(true)
        .setAutocomplete(true),
    ),
  autocomplete: campaignAutocomplete,
  handler: async (interaction: ChatInputCommandInteraction) => {
    const { guildId } = interaction;
    if (!guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }
    const underWay = new StartUnderWay(guildId);
    try {
      await startRecording(interaction, guildId, underWay);
    } catch (error) {
      if (!(error instanceof StartStoppedError)) throw error;
      console.log(`[start] not recording in ${guildId}: ${error.message}`);
      await interaction.editReply(STOPPED_REPLY);
    } finally {
      underWay.close(null);
    }
  },
};

async function startRecording(
  interaction: ChatInputCommandInteraction,
  guildId: string,
  underWay: StartUnderWay,
): Promise<void> {
  // Acknowledge before any database work: Discord drops an interaction that
  // isn't answered within 3 seconds. The deferred reply is private so the
  // validation errors below stay private; success is announced publicly.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // A recording from before a restart may still be waiting to be resumed: that
  // comes first, and no later than now.
  await tryResumeNow(guildId);
  if (getActiveSession(guildId)) {
    await interaction.editReply(ALREADY_RECORDING_REPLY);
    return;
  }
  // Any other session is only being saved, which goes on in the background.
  retryFailedStarts(guildId);

  const guild = interaction.guild;
  if (!guild) {
    await interaction.editReply("This command only works in a server Libby has joined.");
    return;
  }

  const campaignId = interaction.options.getString("campaign", true);
  if (campaignId === NO_CAMPAIGN_VALUE) {
    await interaction.editReply(NO_CAMPAIGN_REPLY);
    return;
  }
  const guildCampaigns = await getCampaignsForGuild(guildId);
  const campaign = guildCampaigns.find((c) => c.id === campaignId);
  if (!campaign) {
    await interaction.editReply("That campaign does not exist in this server.");
    return;
  }
  // Still private: the deferred reply is ephemeral until postStartNotice() below.
  // Only for a campaign of this server: a typed value may be anything.
  const control = await checkRecordingControl(interaction.user.id, campaignId, "start");
  if (!control.allowed) {
    await interaction.editReply(control.reply);
    return;
  }
  const { record } = control;
  underWay.allow((userId) => allows(record, userId));
  underWay.check();

  const voiceChannelId = guild.voiceStates.cache.get(interaction.user.id)?.channelId;
  if (!voiceChannelId) {
    await interaction.editReply("You must be in a voice channel to use this command.");
    return;
  }

  const voiceChannel = guild.channels.cache.get(voiceChannelId) as VoiceBasedChannel | null;
  if (!voiceChannel) {
    await interaction.editReply(
      "Libby couldn't find your voice channel. Rejoin it and try `/start` again.",
    );
    return;
  }

  const channelId = voiceChannel.id;
  const sessionId = newSessionId();
  const sessionDir = path.join(recordingsDir(), guildId, sessionId);

  noteStartedHere(sessionId);
  // Made here, so that both ids are known when the reply to the insert is lost.
  const runId = randomUUID();

  const startedAt = new Date();
  let session: RecordingSession | null = null;
  let opened: boolean;
  const attach = () => {
    underWay.check();
    // First, as it takes the session's directory along while that is empty.
    forgetFailedStart(sessionDir);
    attachRecordingSession(
      interaction.client,
      voiceChannel,
      guildId,
      channelId,
      sessionId,
      runId,
      sessionDir,
      campaignId,
      null,
      startedAt,
      control.record,
    );
    // Looked up now: it may have ended by the time the notice is posted.
    session = getActiveSession(guildId);
    underWay.close(session);
  };
  // Should she restart before she records, recovery must not begin to: someone
  // may have used /stop.
  noteFailedStart({ guildId, sessionId, runId, sessionDir });
  try {
    opened = await openRecording(
      interaction.client,
      {
        id: sessionId,
        runId,
        guildId,
        channelId,
        notificationChannelId: interaction.channelId,
        campaignId,
        sessionDir,
        recordingsDisk: nameRecordingsDisk(recordingsDir()),
      },
      attach,
    );
  } catch (error) {
    // The session may be open with nothing recording it. This doesn't wait:
    // the database may be down.
    closeFailedStart({ guildId, sessionId, runId, sessionDir });
    throw error;
  }
  if (!opened) {
    // Someone else's /start was first.
    forgetFailedStart(sessionDir);
    await interaction.editReply(ALREADY_RECORDING_REPLY);
    return;
  }

  // Read only now that Libby is recording: billing never refuses or delays a
  // recording, it only adds a line about the recap.
  const { note, waits } = await readStartNote(campaignId);
  const input = {
    campaignId,
    campaignName: control.record.campaignName,
    sessionId,
    voiceChannelId: channelId,
    startedBy: interaction.user.id,
    startedAt,
    webUrl: WEB_URL,
    note,
    waits,
  };
  const started = {
    guildId,
    sessionId,
    runId,
    channelId: interaction.channelId,
    voiceChannelId: channelId,
    session,
  };
  await postStartNotice(interaction, recordingNotice(input), started, startedReply(input));
}
