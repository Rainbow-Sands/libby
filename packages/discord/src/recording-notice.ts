import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  type APIEmbed,
  type APIEmbedField,
  type Client,
  type Message,
} from "discord.js";
import { getRecordingNotice } from "@rainbot/db";
import { WEB_URL } from "./env.ts";
import { formatDuration } from "./commands/replies.ts";
import { RECAP_COMING, readStopped } from "./commands/dm-access.ts";

// The public notice /start posts: what is being recorded, who started it and
// when, a Stop recording button and a link to the live transcript. When the
// recording ends, however it ends, the notice is edited to say so and its
// button is disabled.

const RECORDING_COLOR = 0xd83c3e;
const STOPPED_COLOR = 0x80848e;

const STOP_BUTTON_PREFIX = "stop-recording:";

// The Stop recording button names its session, so a click on an old notice
// can't stop a newer recording.
export function stopButtonId(sessionId: string): string {
  return `${STOP_BUTTON_PREFIX}${sessionId}`;
}

// The session a Stop recording button belongs to, or null for any other button.
export function parseStopButtonId(customId: string): string | null {
  if (!customId.startsWith(STOP_BUTTON_PREFIX)) return null;
  return customId.slice(STOP_BUTTON_PREFIX.length) || null;
}

export function sessionPageUrl(webUrl: string, campaignId: string, sessionId: string): string {
  return `${webUrl.replace(/\/$/, "")}/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}`;
}

export interface RecordingNoticeInput {
  campaignId: string;
  campaignName: string;
  sessionId: string;
  voiceChannelId: string;
  startedBy: string;
  startedAt: Date;
  webUrl: string;
  // A line under the title: how many trial sessions the DM has left, or that
  // the recap waits for a subscription.
  note?: string | null;
  // The session will wait for billing, so there is no live transcript.
  waits?: boolean;
}

function buttons(sessionId: string, url: string, recording: boolean, noTranscript = false) {
  const transcript = recording ? "Live transcript" : "Transcript";
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(stopButtonId(sessionId))
      .setStyle(recording ? ButtonStyle.Danger : ButtonStyle.Secondary)
      .setLabel(recording ? "Stop recording" : "Recording stopped")
      .setDisabled(!recording),
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setLabel(noTranscript ? "Session page" : transcript)
      .setURL(url),
  );
}

export function recordingNotice(input: RecordingNoticeInput) {
  const unix = Math.floor(input.startedAt.getTime() / 1000);
  const embed = new EmbedBuilder()
    .setColor(RECORDING_COLOR)
    .setTitle("Libby is recording")
    .addFields(
      { name: "Campaign", value: input.campaignName, inline: true },
      { name: "Voice channel", value: `<#${input.voiceChannelId}>`, inline: true },
      { name: "Started by", value: `<@${input.startedBy}> at <t:${unix}:t>`, inline: true },
    );
  if (input.note) embed.setDescription(input.note);
  const url = sessionPageUrl(input.webUrl, input.campaignId, input.sessionId);
  return {
    embeds: [embed.toJSON()],
    components: [buttons(input.sessionId, url, true, input.waits).toJSON()],
    // The notice names the person who started it without pinging them.
    allowedMentions: { parse: [] },
  };
}

export interface StoppedNoticeInput {
  sessionId: string;
  // The session page the Transcript button links to.
  transcriptUrl: string;
  // How long it recorded, when known (a session closed by recovery after a
  // crash doesn't know when it really stopped).
  durationMs?: number;
  // What happens to the recap (readStopped); that it is coming by default.
  recapNote?: string;
  // The session waits for billing and none of it is transcribed yet.
  noTranscript?: boolean;
}

// The notice once recording has ended. It keeps the original notice's details
// (campaign, voice channel, who started it and when).
export function stoppedNotice(previous: APIEmbed | undefined, input: StoppedNoticeInput) {
  const fields: APIEmbedField[] = previous?.fields ?? [];
  const embed = new EmbedBuilder()
    .setColor(STOPPED_COLOR)
    .setTitle(
      input.durationMs === undefined
        ? "Recording stopped"
        : `Recording stopped after ${formatDuration(input.durationMs)}`,
    )
    .setDescription(input.recapNote ?? RECAP_COMING)
    .addFields(fields);
  return {
    embeds: [embed.toJSON()],
    components: [buttons(input.sessionId, input.transcriptUrl, false, input.noTranscript).toJSON()],
    allowedMentions: { parse: [] },
  };
}

interface NoticeButton {
  customId?: string | null;
  url?: string | null;
  disabled?: boolean | null;
}

function noticeButtons(message: Pick<Message, "components">): NoticeButton[] {
  return message.components.flatMap((row) =>
    "components" in row ? (row.components as NoticeButton[]) : [],
  );
}

// True while a notice still offers its Stop recording button.
export function noticeIsLive(message: Pick<Message, "components">): boolean {
  return noticeButtons(message).some(
    (button) => !button.disabled && !!button.customId && parseStopButtonId(button.customId),
  );
}

// The session page a notice links to, if it has the link button.
export function noticeTranscriptUrl(message: Pick<Message, "components">): string | null {
  return noticeButtons(message).find((button) => button.url)?.url ?? null;
}

// Edits a recording's notice to say it stopped. Safe to call more than once,
// and for sessions without a notice. Never rejects: the notice is a courtesy,
// and a failure to edit it must not get in the way of ending the session.
export async function closeRecordingNotice(
  client: Client,
  runId: string,
  durationMs?: number,
): Promise<void> {
  try {
    const notice = await getRecordingNotice(runId);
    if (!notice) return;
    const channel = await client.channels.fetch(notice.channelId);
    if (!channel?.isTextBased()) return;
    const message = await channel.messages.fetch(notice.messageId);
    // Don't replace a notice that already says how long it recorded.
    if (durationMs === undefined && !noticeIsLive(message)) return;
    await message.edit(
      stoppedNotice(message.embeds[0]?.toJSON(), {
        sessionId: notice.sessionId,
        transcriptUrl: sessionPageUrl(WEB_URL, notice.campaignId, notice.sessionId),
        durationMs,
        ...(await readStopped(notice.sessionId)),
      }),
    );
  } catch (error) {
    console.error(`[notice] could not update the recording notice for run ${runId}:`, error);
  }
}
