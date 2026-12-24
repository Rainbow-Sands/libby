import {
  MessageFlags,
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  type APIEmbed,
} from "discord.js";

// Validation, permission and failure replies are only shown to the person who
// ran the command, so a mistyped command doesn't leave an error in the game
// channel. Only state changes the table should see are posted publicly.
export function privately(content: string): { content: string; flags: MessageFlags.Ephemeral } {
  return { content, flags: MessageFlags.Ephemeral };
}

// Acknowledges a command privately before slow work. False when Discord no
// longer takes an answer: a click or command sent while Libby had lost Discord
// arrives once the bot is back, too late to answer but not to act on.
export async function deferPrivately(interaction: {
  deferReply(options: { flags: MessageFlags.Ephemeral }): Promise<unknown>;
}): Promise<boolean> {
  try {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    return true;
  } catch (error) {
    console.error("Could not acknowledge a command, carrying it out anyway:", error);
    return false;
  }
}

// Tells the caller how a command went that has already done its work, if Discord
// still takes an answer (deferPrivately).
export async function answerIfPossible(
  answerable: boolean,
  answer: () => Promise<unknown>,
): Promise<void> {
  if (!answerable) return;
  try {
    await answer();
  } catch (error) {
    console.error("Could not answer a command that was carried out:", error);
  }
}

// A message with more than text, such as the recording notice's embed.
export interface AnnouncePayload {
  content?: string;
  embeds?: APIEmbed[];
  components?: APIActionRowComponent<APIComponentInMessageActionRow>[];
  allowedMentions?: { parse: never[]; users?: string[] };
}

// The parts of a deferred interaction `announce` needs.
export interface DeferredInteraction {
  commandName: string;
  editReply(content: string | AnnouncePayload): Promise<unknown>;
  followUp(options: AnnouncePayload): Promise<unknown>;
  deleteReply(): Promise<unknown>;
}

// Posts a public message for a command whose reply was deferred ephemerally
// (so its validation errors stay private). A deferred reply can't change its
// visibility, so the private reply is filled in first, then the public
// follow-up is posted and the private copy removed. If the follow-up fails the
// caller still has the private copy, which `privateCopy` words differently when
// the message wouldn't stay true: nobody updates that one. Returns the public message's id, or null
// when it couldn't be posted.
export async function announce(
  interaction: DeferredInteraction,
  message: string | AnnouncePayload,
  privateCopy: string | AnnouncePayload = message,
): Promise<string | null> {
  await interaction.editReply(privateCopy);
  try {
    const posted = await interaction.followUp(
      typeof message === "string" ? { content: message } : message,
    );
    // The public message is out, whatever becomes of the private copy.
    await interaction
      .deleteReply()
      .catch((error: unknown) =>
        console.error(`Could not remove the private reply for /${interaction.commandName}:`, error),
      );
    return messageId(posted);
  } catch (error) {
    console.error(`Could not post the public reply for /${interaction.commandName}:`, error);
    return null;
  }
}

function messageId(message: unknown): string | null {
  if (typeof message !== "object" || message === null || !("id" in message)) return null;
  return typeof message.id === "string" ? message.id : null;
}

export function sessionPageUrl(webUrl: string, campaignId: string, sessionId: string): string {
  return `${webUrl.replace(/\/$/, "")}/campaigns/${encodeURIComponent(campaignId)}/sessions/${encodeURIComponent(sessionId)}`;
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
