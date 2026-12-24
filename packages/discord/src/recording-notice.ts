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
import { formatDuration, sessionPageUrl } from "./commands/replies.ts";

// The public notice /start posts: what is being recorded, who started it and
// when, a Stop recording button and a link to the live transcript. When the
// recording ends, however it ends, the notice is edited to say so and its
// button is disabled.

const RECORDING_COLOR = 0xd83c3e;
const RECORDING_TITLE = "Libby is recording";
const NOT_RECORDING_TITLE = "Libby is not recording right now";
const STOPPED_COLOR = 0x80848e;

const STOPPED_TITLE = "Recording stopped";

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

const NO_TRANSCRIPT_LABEL = "Session page";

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
      .setLabel(noTranscript ? NO_TRANSCRIPT_LABEL : transcript)
      .setURL(url),
  );
}

export function recordingNotice(input: RecordingNoticeInput) {
  const unix = Math.floor(input.startedAt.getTime() / 1000);
  const embed = new EmbedBuilder()
    .setColor(RECORDING_COLOR)
    .setTitle(RECORDING_TITLE)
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

// What only the person who ran /start sees, for as long as the notice isn't
// posted or when it can't be. Discord lets it be changed for 15 minutes only, so
// it must still be true once the recording has ended.
export function startedReply(
  input: Pick<RecordingNoticeInput, "campaignName" | "voiceChannelId" | "startedAt">,
): string {
  const unix = Math.floor(input.startedAt.getTime() / 1000);
  return (
    `Libby started recording **${input.campaignName}** in <#${input.voiceChannelId}> ` +
    `at <t:${unix}:t>. \`/stop\` ends the recording.`
  );
}

// The same once neither that channel nor the voice channel's own chat, unless
// they are one, takes the notice. It stays there too.
export function tellPlayersReply(reply: string, onlyOneChannel: boolean): string {
  const where = onlyOneChannel ? "in this channel" : "here or in the voice channel's chat";
  return `${reply}\nLibby couldn't post the recording notice ${where}, so please tell your players about the recording.`;
}

export interface StoppedNoticeInput {
  sessionId: string;
  // The session page the Transcript button links to.
  transcriptUrl: string;
  // How long the session lasted, when known (a session closed by recovery after a
  // crash doesn't know when it really stopped).
  durationMs?: number;
  // What became of the session (stopNote), when known.
  note?: string | null;
  // The session waits for billing and none of it is transcribed yet.
  noTranscript?: boolean;
}

// A stopped notice's text: how long the session lasted, if it says so, and what
// became of it.
function readDescription(embed: APIEmbed | undefined) {
  const [, lasted = null, note] =
    /^(The session lasted [^.]+\.)?\s*(.*)$/s.exec(embed?.description ?? "") ?? [];
  return { lasted, note: note || null };
}

// The notice once recording has ended. It keeps the original notice's details
// (campaign, voice channel, who started it and when).
export function stoppedNotice(previous: APIEmbed | undefined, input: StoppedNoticeInput) {
  const fields: APIEmbedField[] = previous?.fields ?? [];
  // A notice that already says how long the session lasted keeps saying so. One
  // from before this wording says it in its title.
  const title = previous?.title?.startsWith(STOPPED_TITLE) ? previous.title : STOPPED_TITLE;
  const lasted =
    input.durationMs === undefined
      ? readDescription(previous).lasted
      : `The session lasted ${formatDuration(input.durationMs)}.`;
  const embed = new EmbedBuilder()
    .setColor(STOPPED_COLOR)
    .setTitle(input.durationMs === undefined ? title : STOPPED_TITLE)
    .addFields(fields);
  const description = [lasted, input.note].filter(Boolean).join(" ");
  if (description) embed.setDescription(description);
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
  label?: string | null;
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

function noticeHasNoTranscript(message: Pick<Message, "components">): boolean {
  return noticeButtons(message).some((button) => button.label === NO_TRANSCRIPT_LABEL);
}

export interface CloseNoticeOptions {
  durationMs?: number;
  // By default the link button keeps what it says about there being one.
  noTranscript?: boolean;
  // Only a notice that still says one of these, or still offers its button, is
  // edited.
  onlyIfSaying?: readonly (string | null)[];
}

// The edits of a notice are made one after the other, by run: a slow one that
// says Libby is saving the audio must not land after what became of it.
const lastEdits = new Map<string, Promise<unknown>>();

function inTurn<T>(runId: string, edit: () => Promise<T>): Promise<T> {
  const before = lastEdits.get(runId);
  const edited = before ? before.then(edit) : edit();
  const over = edited.then(
    () => undefined,
    () => undefined,
  );
  lastEdits.set(runId, over);
  void over.then(() => {
    if (lastEdits.get(runId) === over) lastEdits.delete(runId);
  });
  return edited;
}

async function fetchNotice(client: Client, runId: string) {
  const notice = await getRecordingNotice(runId);
  if (!notice) return null;
  const channel = await client.channels.fetch(notice.channelId);
  if (!channel?.isTextBased()) return null;
  return { ...notice, message: await channel.messages.fetch(notice.messageId) };
}

// Makes the title of a live notice say whether Libby records right now, since
// it stays up through an outage. Everything else stays, so the button still
// ends the session. `wanted` is asked last: the bot may be back, or the session
// over, by the time Discord has answered. Rejects if Discord fails.
export function showRecording(
  client: Client,
  runId: string,
  recording: boolean,
  wanted: () => boolean,
): Promise<void> {
  return inTurn(runId, () => editTitle(client, runId, recording, wanted));
}

async function editTitle(
  client: Client,
  runId: string,
  recording: boolean,
  wanted: () => boolean,
): Promise<void> {
  const notice = await fetchNotice(client, runId);
  if (!notice || !noticeIsLive(notice.message) || !wanted()) return;
  const embed = notice.message.embeds[0]?.toJSON();
  const title = recording ? RECORDING_TITLE : NOT_RECORDING_TITLE;
  if (!embed || embed.title === title) return;
  await notice.message.edit({
    embeds: [{ ...embed, title, color: recording ? RECORDING_COLOR : STOPPED_COLOR }],
    allowedMentions: { parse: [] },
  });
}

// Edits a recording's notice to say it stopped and what became of it. Safe to
// call more than once, and for sessions without a notice. Returns whether the
// notice was edited. Never rejects: the notice is a courtesy, and a failure to
// edit it must not get in the way of ending the session.
export function closeRecordingNotice(
  client: Client,
  runId: string,
  note: string | null,
  options: CloseNoticeOptions = {},
): Promise<boolean> {
  return inTurn(runId, () => editNotice(client, runId, note, options));
}

async function editNotice(
  client: Client,
  runId: string,
  note: string | null,
  { durationMs, noTranscript, onlyIfSaying }: CloseNoticeOptions,
): Promise<boolean> {
  try {
    const notice = await fetchNotice(client, runId);
    if (!notice) return false;
    const { message } = notice;
    const embed = message.embeds[0]?.toJSON();
    if (
      onlyIfSaying &&
      !noticeIsLive(message) &&
      !onlyIfSaying.includes(readDescription(embed).note)
    ) {
      return false;
    }
    await message.edit(
      stoppedNotice(embed, {
        sessionId: notice.sessionId,
        transcriptUrl: sessionPageUrl(WEB_URL, notice.campaignId, notice.sessionId),
        durationMs,
        note,
        noTranscript: noTranscript ?? noticeHasNoTranscript(message),
      }),
    );
    return true;
  } catch (error) {
    console.error(`[notice] could not update the recording notice for run ${runId}:`, error);
    return false;
  }
}
