import { MessageFlags } from "discord.js";

// Validation, permission and failure replies are only shown to the person who
// ran the command, so a mistyped command doesn't leave an error in the game
// channel. Only state changes the table should see are posted publicly.
export function privately(content: string): { content: string; flags: MessageFlags.Ephemeral } {
  return { content, flags: MessageFlags.Ephemeral };
}

// The parts of a deferred interaction `announce` needs.
export interface DeferredInteraction {
  commandName: string;
  editReply(content: string): Promise<unknown>;
  followUp(options: { content: string }): Promise<unknown>;
  deleteReply(): Promise<unknown>;
}

// Posts a public message for a command whose reply was deferred ephemerally
// (so its validation errors stay private). A deferred reply can't change its
// visibility, so the private reply is filled in first, then the public
// follow-up is posted and the private copy removed. If the follow-up fails the
// caller still has the private copy.
export async function announce(interaction: DeferredInteraction, content: string): Promise<void> {
  await interaction.editReply(content);
  try {
    await interaction.followUp({ content });
    await interaction.deleteReply();
  } catch (error) {
    console.error(`Could not post the public reply for /${interaction.commandName}:`, error);
  }
}

// "3h 02m", "42m" or "35s".
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, "0")}m` : `${minutes}m`;
}
