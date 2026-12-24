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
import { watchGatewayGone, type GatewayGoneOptions } from "./gateway.ts";
import { ASK_LIBBY_WORKS, DISCORD_TOKEN, DISCORD_APPLICATION_ID } from "./env.ts";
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

const REGISTER_RETRY_MS = [5_000, 30_000, 60_000, 5 * 60_000];

// Tries until Discord takes the commands: it keeps those of an earlier start
// meanwhile, and nothing else waits for this. Never rejects.
export async function keepRegisteringCommands(signal?: AbortSignal): Promise<void> {
  const aborted = new Promise<void>((resolve) =>
    signal?.addEventListener("abort", () => resolve(), { once: true }),
  );
  for (let tries = 0; ; tries++) {
    if (signal?.aborted) return;
    try {
      await registerCommands();
      return;
    } catch (error) {
      console.error("Could not register the commands, trying again:", error);
    }
    const delay = REGISTER_RETRY_MS[Math.min(tries, REGISTER_RETRY_MS.length - 1)];
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([aborted, new Promise((resolve) => (timer = setTimeout(resolve, delay)))]);
    clearTimeout(timer);
  }
}

// GuildMessages and the privileged MessageContent intent let Libby see replies to
// her and read the messages of a reply chain. MessageContent must be switched on
// in the Discord developer portal (Bot › Privileged Gateway Intents), or Discord
// refuses the login. Only Ask Libby needs it, so she then comes without.
// `gone.onGone` hears when only a new process gets her back, once she was logged
// in. Until then this rejects.
export const startBot = async (gone: GatewayGoneOptions) => {
  console.log("Starting the bot.");
  try {
    return await logIn({ canRead: true, gone });
  } catch (error) {
    if (!(error instanceof Error) || !/disallowed intents/i.test(error.message)) throw error;
    console.error(
      "The Message Content intent is off in the Discord developer portal. Ask Libby is off in Discord; recording works as usual.",
    );
    return logIn({ canRead: false, gone });
  }
};

const logIn = async ({ canRead, gone }: { canRead: boolean; gone: GatewayGoneOptions }) => {
  const bot = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
      ...(canRead ? [GatewayIntentBits.MessageContent] : []),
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
    void handleAskMessage(message, { closed: !canRead || !ASK_LIBBY_WORKS });
  });

  await bot.login(DISCORD_TOKEN);
  watchGatewayGone(bot, gone);
  await ready;

  return { bot };
};
