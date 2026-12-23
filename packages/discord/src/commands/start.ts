import {
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type VoiceBasedChannel,
} from "discord.js";
import {
  getCampaignsForGuild,
  hasOpenRecordingForGuild,
  RecordingAlreadyOpenError,
  setRecordingNoticeMessage,
} from "@rainbot/db";
import { startRecordingSession } from "@rainbot/worker";
import { tryRecoveryNow } from "../pending-recovery.ts";
import { getActiveSession, noteStartedHere } from "../recording.ts";
import { attachRecordingSession } from "../session.ts";
import { NO_CAMPAIGN_REPLY, NO_CAMPAIGN_VALUE, campaignAutocomplete } from "./autocomplete.ts";
import { announce, privately } from "./replies.ts";
import { checkRecordingControl } from "./recording-control.ts";
import { isRefusedByDiscord, postUntilSent } from "../post-retry.ts";
import { recordingNotice } from "../recording-notice.ts";
import { WEB_URL } from "../env.ts";
import { readStartNote } from "./dm-access.ts";
import { closeFailedStart, finishFailedStarts } from "../failed-start.ts";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { recordingsDir } from "../recordings-dir.ts";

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
    if (!interaction.guildId) {
      await interaction.reply(privately("This command can only be used in a server."));
      return;
    }

    const guildId = interaction.guildId;

    // Acknowledge before any database work: Discord drops an interaction that
    // isn't answered within 3 seconds. The deferred reply is private so the
    // validation errors below stay private; success is announced publicly.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    // A recording from before a restart may still be waiting to be resumed or
    // closed: that comes first, and no later than now.
    await tryRecoveryNow(guildId);
    if (getActiveSession(guildId)) {
      await interaction.editReply(ALREADY_RECORDING_REPLY);
      return;
    }
    await finishFailedStarts(guildId);
    if (await hasOpenRecordingForGuild(guildId)) {
      await interaction.editReply(ALREADY_RECORDING_REPLY);
      return;
    }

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
    // Still private: the deferred reply is ephemeral until announce() below.
    // Only for a campaign of this server: a typed value may be anything.
    const control = await checkRecordingControl(interaction.user.id, campaignId, "start");
    if (!control.allowed) {
      await interaction.editReply(control.reply);
      return;
    }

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
    try {
      await startRecordingSession({
        id: sessionId,
        runId,
        guildId,
        channelId,
        notificationChannelId: interaction.channelId,
        campaignId,
        sessionDir,
      });
      attachRecordingSession(
        interaction.client,
        voiceChannel,
        guildId,
        channelId,
        sessionId,
        runId,
        sessionDir,
        campaignId,
        0,
        startedAt,
      );
    } catch (error) {
      // Someone else's /start was first, and the database refused this one.
      if (error instanceof RecordingAlreadyOpenError) {
        await interaction.editReply(ALREADY_RECORDING_REPLY);
        return;
      }
      // The session may be open with nothing recording it, which would keep
      // /start refused. This doesn't wait: the database may be down.
      closeFailedStart({ guildId, sessionId, runId, sessionDir });
      throw error;
    }

    // Read only now that Libby is recording: billing never refuses or delays a
    // recording, it only adds a line about the recap.
    const { note, waits } = await readStartNote(campaignId);
    const notice = recordingNotice({
      campaignId,
      campaignName: control.campaignName,
      sessionId,
      voiceChannelId: channelId,
      startedBy: interaction.user.id,
      startedAt,
      webUrl: WEB_URL,
      note,
      waits,
    });
    // Remembered so the notice can say the recording stopped, even after a restart.
    const remember = (noticeId: string) =>
      setRecordingNoticeMessage(runId, noticeId).catch((error: unknown) =>
        console.error(`Could not save the recording notice for session ${sessionId}:`, error),
      );
    // Libby is recording: from here on nothing may say that /start failed.
    const noticeId = await announce(interaction, notice).catch((error: unknown) => {
      console.error(`Could not answer the /start of session ${sessionId}:`, error);
      return null;
    });
    if (noticeId) {
      await remember(noticeId);
      return;
    }
    // Nobody may be recorded without being told, so the notice goes to the
    // channel itself, for as long as it takes while Libby records.
    void postUntilSent(
      `the notice of ${sessionId}`,
      async () => {
        const channel = await interaction.client.channels.fetch(interaction.channelId);
        if (channel?.isSendable()) await remember((await channel.send(notice)).id);
      },
      {
        wanted: () => getActiveSession(guildId)?.sessionId === sessionId,
        hopeless: isRefusedByDiscord,
      },
    );
  },
};
