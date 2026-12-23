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
  setRecordingNoticeMessage,
} from "@rainbot/db";
import {
  beginSessionShutdown,
  finishSessionShutdown,
  startRecordingSession,
} from "@rainbot/worker";
import { tryRecoveryNow } from "../pending-recovery.ts";
import { getActiveSession, noteStartedHere } from "../recording.ts";
import { attachRecordingSession } from "../session.ts";
import { NO_CAMPAIGN_REPLY, NO_CAMPAIGN_VALUE, campaignAutocomplete } from "./autocomplete.ts";
import { announce, privately } from "./replies.ts";
import { checkRecordingControl } from "./recording-control.ts";
import { recordingNotice } from "../recording-notice.ts";
import { WEB_URL } from "../env.ts";
import { readStartNote } from "./dm-access.ts";
import { rm } from "node:fs/promises";
import path from "node:path";
import { recordingsDir } from "../recordings-dir.ts";

async function closeUnattachedSession(
  sessionId: string,
  runId: string,
  sessionDir: string,
): Promise<void> {
  try {
    await beginSessionShutdown(sessionId, runId);
    await finishSessionShutdown(sessionId, runId);
  } catch (error) {
    console.error(`Could not close session ${sessionId} after a failed /start:`, error);
  } finally {
    await rm(sessionDir, { recursive: true, force: true });
  }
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
    if (getActiveSession(guildId) || (await hasOpenRecordingForGuild(guildId))) {
      await interaction.editReply(
        "A recording is already in progress. Use `/stop` to stop it first.",
      );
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
    const sessionId = Date.now().toString();
    const sessionDir = path.join(recordingsDir(), guildId, sessionId);

    noteStartedHere(sessionId);
    const startedAt = new Date();
    const runId = await startRecordingSession({
      id: sessionId,
      guildId,
      channelId,
      notificationChannelId: interaction.channelId,
      campaignId,
      sessionDir,
    });

    try {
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
      // The session row is open but nothing is recording it. Close it now so
      // the guild isn't stuck with a recording neither /start nor /stop can
      // touch until the next restart.
      await closeUnattachedSession(sessionId, runId, sessionDir);
      throw error;
    }

    // Read only now that Libby is recording: billing never refuses or delays a
    // recording, it only adds a line about the recap.
    const { note, waits } = await readStartNote(campaignId);
    const noticeId = await announce(
      interaction,
      recordingNotice({
        campaignId,
        campaignName: control.campaignName,
        sessionId,
        voiceChannelId: channelId,
        startedBy: interaction.user.id,
        startedAt,
        webUrl: WEB_URL,
        note,
        waits,
      }),
    );
    if (noticeId) {
      // Remembered so the notice can say the recording stopped, even after a restart.
      await setRecordingNoticeMessage(runId, noticeId).catch((error: unknown) =>
        console.error(`Could not save the recording notice for session ${sessionId}:`, error),
      );
    }
  },
};
