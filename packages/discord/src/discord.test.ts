// Logging in and registering commands, with a client that stands in for Discord.
import { EventEmitter } from "node:events";
import { GatewayIntentBits } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const discord = vi.hoisted(() => ({
  clients: [] as { intents: number[]; emit: (event: string, ...args: unknown[]) => boolean }[],
  login: vi.fn(),
  put: vi.fn(),
}));
vi.mock("discord.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("discord.js")>()),
  Client: class extends EventEmitter {
    intents: number[];
    constructor({ intents }: { intents: number[] }) {
      super();
      this.intents = intents;
      discord.clients.push(this);
    }
    async login() {
      await discord.login(this.intents);
      this.emit("clientReady", { user: { tag: "libby" } });
    }
  },
  REST: class {
    setToken() {
      return this;
    }
    put = discord.put;
  },
}));
const env = vi.hoisted(() => ({
  ASK_LIBBY_WORKS: true,
  DISCORD_TOKEN: "token",
  DISCORD_APPLICATION_ID: "1",
  WEB_URL: "https://libby.example",
}));
vi.mock("./env.ts", () => env);
const ask = vi.hoisted(() => ({ handleAskMessage: vi.fn(async () => {}) }));
vi.mock("./ask/handler.ts", () => ask);
for (const name of [
  "start",
  "stop",
  "link-campaign",
  "add-player",
  "remove-player",
  "reminder",
  "skip-recapper",
]) {
  const key = name.replace(/-(.)/g, (_, letter: string) => letter.toUpperCase());
  vi.doMock(`./commands/${name}.ts`, () => ({ [key]: { data: { toJSON: () => ({ name }) } } }));
}
vi.mock("./commands/stop-button.ts", () => ({ stopButton: vi.fn() }));

const { keepRegisteringCommands, startBot } = await import("./discord.ts");

beforeEach(() => {
  vi.resetAllMocks();
  discord.clients.length = 0;
  env.ASK_LIBBY_WORKS = true;
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => void vi.useRealTimers());

const asked = () => {
  discord.clients.at(-1)!.emit("messageCreate", { id: "message" });
  return ask.handleAskMessage.mock.calls.at(-1);
};

describe("logging in", () => {
  it("comes with Ask Libby when all is set up", async () => {
    await startBot();
    expect(discord.clients).toHaveLength(1);
    expect(discord.clients[0]!.intents).toContain(GatewayIntentBits.MessageContent);
    expect(asked()).toEqual([{ id: "message" }, { closed: false }]);
  });

  it("comes without it when the Message Content intent is off", async () => {
    discord.login.mockImplementation(async (intents: number[]) => {
      // As @discordjs/ws words it.
      if (intents.includes(GatewayIntentBits.MessageContent)) {
        throw new Error("Used disallowed intents");
      }
    });
    const { bot } = await startBot();
    expect(bot).toBe(discord.clients[1]);
    expect(discord.clients[1]!.intents).toEqual([
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.GuildMessages,
    ]);
    expect(asked()).toEqual([{ id: "message" }, { closed: true }]);
  });

  it("comes without it when its settings are bad", async () => {
    env.ASK_LIBBY_WORKS = false;
    await startBot();
    expect(asked()).toEqual([{ id: "message" }, { closed: true }]);
  });

  it("fails with any other error, for the restart to try again", async () => {
    discord.login.mockRejectedValue(new Error("An invalid token was provided."));
    await expect(startBot()).rejects.toThrow("invalid token");
    expect(discord.clients).toHaveLength(1);
  });
});

describe("registering the commands", () => {
  it("tries until Discord takes them", async () => {
    discord.put.mockRejectedValueOnce(new Error("503")).mockRejectedValueOnce(new Error("503"));
    vi.useFakeTimers();
    const registering = keepRegisteringCommands();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(discord.put).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(30_001);
    await registering;
    expect(discord.put).toHaveBeenCalledTimes(3);
  });

  it("stops trying when the process shuts down", async () => {
    discord.put.mockRejectedValue(new Error("503"));
    const stopping = new AbortController();
    const registering = keepRegisteringCommands(stopping.signal);
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    stopping.abort();
    await registering;
    expect(discord.put).toHaveBeenCalledOnce();
  });
});
