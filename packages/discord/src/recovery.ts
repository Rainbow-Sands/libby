import type { Client, VoiceBasedChannel } from "discord.js";
import { getRecoverableSessionsForGuild, type RecoverableSessionStatus } from "@rainbot/db";
import { beginSessionShutdown, finishSessionShutdown } from "@rainbot/worker";
import { attachRecordingSession } from "./session.ts";
import { removeSavedClips, saveUnsavedClips } from "./clip-files.ts";

async function closeRecoveredSession(
  sessionId: string,
  runId: string,
  status: RecoverableSessionStatus,
  sessionDir: string,
): Promise<void> {
  if (status === "recording") await beginSessionShutdown(sessionId, runId);
  try {
    await finishSessionShutdown(sessionId, runId);
  } finally {
    await removeSavedClips(sessionId, sessionDir);
  }
}

export async function recoverSessions(bot: Client): Promise<void> {
  console.log("Recovering active sessions from Postgres.");

  for (const [guildId, guild] of bot.guilds.cache) {
    for (const session of await getRecoverableSessionsForGuild(guildId)) {
      const segmentCount = await saveUnsavedClips(session.id, session.runId, session.sessionDir);

      if (session.status === "closing") {
        console.log(`[recovery] completing shutdown for session ${session.id}`);
        await closeRecoveredSession(session.id, session.runId, session.status, session.sessionDir);
        continue;
      }

      const channel = guild.channels.cache.get(session.channelId);
      if (!channel?.isVoiceBased()) {
        console.log(`[recovery] channel ${session.channelId} not found, ending session`);
        await closeRecoveredSession(session.id, session.runId, session.status, session.sessionDir);
        continue;
      }

      const voiceChannel = channel as VoiceBasedChannel;
      const humanCount = [...voiceChannel.members.values()].filter(
        (member) => !member.user.bot,
      ).length;
      if (humanCount === 0) {
        console.log(`[recovery] channel empty for session ${session.id}, ending session`);
        await closeRecoveredSession(session.id, session.runId, session.status, session.sessionDir);
        continue;
      }

      console.log(`[recovery] resuming session ${session.id} in guild ${guildId}`);
      attachRecordingSession(
        bot,
        voiceChannel,
        guildId,
        session.channelId,
        session.id,
        session.runId,
        session.sessionDir,
        segmentCount,
        session.startedAt,
      );
    }
  }
}
