import type { Client } from "discord.js";
import { setRecordingNoticeMessage } from "@rainbot/db";
import { announce, type DeferredInteraction } from "./commands/replies.ts";
import { isRefusedByDiscord, postUntilSent, retryForADay } from "./post-retry.ts";
import { getActiveSession, type RecordingSession } from "./recording.ts";
import {
  closeRecordingNotice,
  tellPlayersReply,
  type recordingNotice,
} from "./recording-notice.ts";
import { SAVING_NOTE } from "./stop-outcome.ts";
import { reportOutcome } from "./stop-report.ts";

type Notice = ReturnType<typeof recordingNotice>;

export interface StartedRecording {
  guildId: string;
  sessionId: string;
  runId: string;
  // Where /start was run.
  channelId: string;
  voiceChannelId: string;
  // As it was when recording began: it may have ended since.
  session: RecordingSession | null;
}

// Says that Libby is recording, once she is. Never rejects: from here on
// nothing may say that /start failed.
//
// Nobody may be recorded without anyone being told. When the public answer to
// /start can't be posted, the notice goes to the channel itself, for as long as
// it takes while Libby records, and when that channel refuses it, to the voice
// channel's own chat. When both refuse, the person who ran /start may still have
// had the private answer; if not even that, the recording ends.
export async function postStartNotice(
  interaction: DeferredInteraction & { client: Client },
  notice: Notice,
  started: StartedRecording,
  // What the person who ran /start sees meanwhile (startedReply).
  reply: string,
): Promise<void> {
  const { sessionId, channelId, voiceChannelId, session } = started;
  const { client } = interaction;

  let answered = true;
  const noticeId = await announce(interaction, notice, reply).catch((error: unknown) => {
    console.error(`Could not answer the /start of session ${sessionId}:`, error);
    answered = false;
    return null;
  });
  if (noticeId) {
    posted(client, started, noticeId);
    return;
  }

  let refused = false;
  const post = async () => {
    for (const id of new Set([channelId, voiceChannelId])) {
      const messageId = await sendUnlessRefused(client, id, notice);
      if (messageId === null) continue;
      if (id !== channelId) {
        // What Libby still has to say goes there too.
        session?.postTo(id);
        posted(client, started, messageId, id);
      } else posted(client, started, messageId);
      return;
    }
    refused = true;
  };
  const wanted = () => isRecording(started);
  void postUntilSent(`the notice of ${sessionId}`, post, { wanted }).then(async () => {
    if (!refused || !wanted()) return;
    if (answered) {
      console.warn(
        `[start] no channel takes the notice of ${sessionId}; only the person who ran /start knows that Libby records`,
      );
      await interaction
        .editReply(tellPlayersReply(reply, channelId === voiceChannelId))
        .catch((error: unknown) =>
          console.error(`[start] could not ask to tell the players of ${sessionId}:`, error),
        );
      return;
    }
    console.error(`[start] ending session ${sessionId}: nobody could be told that Libby records`);
    // What was recorded is kept, and a shutdown that fails is tried again.
    await session
      ?.end()
      .catch((error: unknown) =>
        console.error(`[start] could not end session ${sessionId}:`, error),
      );
  });
}

function isRecording({ guildId, sessionId }: StartedRecording): boolean {
  return getActiveSession(guildId)?.sessionId === sessionId;
}

// The message's id, or null when the channel doesn't take it. Rejects when
// Discord may take it later.
async function sendUnlessRefused(
  client: Client,
  channelId: string,
  notice: Notice,
): Promise<string | null> {
  try {
    const channel = await client.channels.fetch(channelId);
    if (channel?.isSendable()) return (await channel.send(notice)).id;
    console.error(`[start] channel ${channelId} is gone or takes no messages`);
  } catch (error) {
    if (!isRefusedByDiscord(error)) throw error;
    console.error(`[start] channel ${channelId} refuses the recording notice:`, error);
  }
  return null;
}

// Remembers the notice, so that it can say the recording stopped, even after a
// restart, and where, for the recap's link. Tried again until it is saved, since
// nothing else would. A recording that ended before that found no notice to edit.
function posted(
  client: Client,
  started: StartedRecording,
  messageId: string,
  // When it isn't where /start was run.
  channelId?: string,
): void {
  const { runId, sessionId, session } = started;
  const save = () => setRecordingNoticeMessage(runId, messageId, channelId);
  void retryForADay(`save where the notice of ${sessionId} is`, save).then(async (saved) => {
    if (!saved || !session || isRecording(started)) return;
    const options = { durationMs: session.lastedMs() };
    // Unless the stop did find it, and says more already.
    await closeRecordingNotice(client, runId, SAVING_NOTE, { ...options, onlyIfSaying: [] });
    await reportOutcome(client, { runId, sessionId }, await session.closed, options);
    const later = await session.settled;
    if (later) await reportOutcome(client, { runId, sessionId }, later, options);
  });
}
