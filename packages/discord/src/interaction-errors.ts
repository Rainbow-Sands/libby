import { MessageFlags } from "discord.js";

const FALLBACK_MESSAGE =
  "Libby ran into a problem with that command and is looking into it. Please try it again in a moment.";

// The parts of a repliable interaction the fallback reply needs. A slash
// command has a commandName, a button a customId.
export interface RepliableInteraction {
  commandName?: string;
  customId?: string;
  deferred: boolean;
  replied: boolean;
  reply(options: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
  editReply(options: { content: string }): Promise<unknown>;
  followUp(options: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
}

function describe(interaction: { commandName?: string; customId?: string }): string {
  return interaction.commandName
    ? `/${interaction.commandName}`
    : `button ${interaction.customId ?? "(unknown)"}`;
}

// Tells the user their command failed, using whichever response is still
// open: an unanswered interaction gets an ephemeral reply, a deferred one has
// its pending response edited, and an answered one gets an ephemeral
// follow-up. A failure here (e.g. the interaction token already expired) is
// logged and swallowed.
export async function sendFallbackReply(interaction: RepliableInteraction): Promise<void> {
  try {
    if (interaction.replied) {
      await interaction.followUp({ content: FALLBACK_MESSAGE, flags: MessageFlags.Ephemeral });
    } else if (interaction.deferred) {
      await interaction.editReply({ content: FALLBACK_MESSAGE });
    } else {
      await interaction.reply({ content: FALLBACK_MESSAGE, flags: MessageFlags.Ephemeral });
    }
  } catch (error) {
    console.error(`Could not send the error reply for ${describe(interaction)}:`, error);
  }
}

// Runs a slash command handler so that a rejection never escapes into the
// client's event emitter: discord.js turns a rejected listener into a Client
// "error" event, which crashes the process.
export async function runCommand<T extends RepliableInteraction>(
  interaction: T,
  handler: (interaction: T) => Promise<unknown>,
): Promise<void> {
  try {
    await handler(interaction);
  } catch (error) {
    console.error(`${describe(interaction)} failed:`, error);
    await sendFallbackReply(interaction);
  }
}

// Runs an autocomplete handler, logging a failure instead of rejecting. An
// autocomplete request has no error response to send.
export async function runAutocomplete<T extends { commandName: string }>(
  interaction: T,
  handler: (interaction: T) => Promise<unknown>,
): Promise<void> {
  try {
    await handler(interaction);
  } catch (error) {
    console.error(`Autocomplete for /${interaction.commandName} failed:`, error);
  }
}

// Logs errors the client emits so an unhandled "error" event doesn't crash
// the process.
export function logClientErrors(client: {
  on(event: "error", listener: (error: Error) => void): unknown;
}): void {
  client.on("error", (error) => {
    console.error("Discord client error:", error);
  });
}
