import { Client, Events, GatewayIntentBits, REST, Routes, type Interaction } from "discord.js";
import { start } from "./commands/start.ts";
import { stop } from "./commands/stop.ts";
import { linkCampaign } from "./commands/link-campaign.ts";
import { addPlayer } from "./commands/add-player.ts";
import { removePlayer } from "./commands/remove-player.ts";
import { reminder } from "./commands/reminder.ts";
import { skipRecapper } from "./commands/skip-recapper.ts";
import { handleAskMessage } from "./ask/handler.ts";
import { stopButton } from "./commands/stop-button.ts";
import { parseStopButtonId } from "./recording-notice.ts";
import { DISCORD_TOKEN, DISCORD_APPLICATION_ID } from "./env.ts";
import { logClientErrors, runAutocomplete, runCommand } from "./interaction-errors.ts";

const commands = {
  start,
  stop,
  "link-campaign": linkCampaign,
  "add-player": addPlayer,
  "remove-player": removePlayer,
  reminder,
  "skip-recapper": skipRecapper,
};

export const registerCommands = async () => {
  console.log("Registering commands.");
  const rest = new REST().setToken(DISCORD_TOKEN);

  await rest.put(Routes.applicationCommands(DISCORD_APPLICATION_ID), {
    body: Object.values(commands).map(({ data }) => data.toJSON()),
  });
};

export const startBot = async () => {
  console.log("Starting the bot.");
  const bot = new Client({
    // GuildMessages and the privileged MessageContent intent let Libby see
    // replies to her and read the messages of a reply chain. MessageContent
    // must be switched on in the Discord developer portal (Bot › Privileged
    // Gateway Intents) or login fails.
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });
  logClientErrors(bot);

  const ready = new Promise<void>((resolve) => {
    bot.once(Events.ClientReady, (c) => {
      console.log(`Discord bot ready. Logged in as ${c.user.tag}`);
      resolve();
    });
  });

  bot.on("interactionCreate", async (interaction: Interaction) => {
    if (interaction.isAutocomplete()) {
      const command = commands[interaction.commandName as keyof typeof commands];
      if (command && "autocomplete" in command) {
        await runAutocomplete(interaction, command.autocomplete);
      }
      return;
    }

    if (interaction.isButton()) {
      if (parseStopButtonId(interaction.customId)) await runCommand(interaction, stopButton);
      return;
    }

    if (!interaction.isChatInputCommand()) {
      return;
    }

    if (interaction.commandName in commands) {
      const command = commands[interaction.commandName as keyof typeof commands];
      await runCommand(interaction, command.handler);
    }
  });

  bot.on(Events.MessageCreate, (message) => {
    void handleAskMessage(message);
  });

  bot.login(DISCORD_TOKEN);
  await ready;

  return { bot };
};
