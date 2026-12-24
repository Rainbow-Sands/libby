import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Events, type Client } from "discord.js";
import { trackSessionCompany } from "./session-company.ts";

const human = { user: { bot: false } };
const bot = { user: { bot: true } };

function setup(present: Record<string, string[]>) {
  const cache = new Map(
    Object.entries(present).map(([id, ids]) => [
      id,
      {
        isVoiceBased: () => true,
        members: new Map(ids.map((m) => [m, m.startsWith("bot") ? bot : human])),
      },
    ]),
  );
  const guild = { id: "guild-1", channels: { cache } };
  const client = Object.assign(new EventEmitter(), {
    guilds: { cache: new Map([[guild.id, guild]]) },
  });
  const state = { channelId: "voice-1", recording: true };
  const onChange = vi.fn();
  const company = trackSessionCompany(client as unknown as Client, "guild-1", {
    channelId: () => state.channelId,
    recording: () => state.recording,
    onChange,
  });
  const set = (id: string, ids: string[]) => {
    cache.get(id)!.members = new Map(ids.map((m) => [m, m.startsWith("bot") ? bot : human]));
    client.emit(Events.VoiceStateUpdate, {}, { guild });
  };
  return { client, guild, company, state, onChange, set };
}

describe("trackSessionCompany", () => {
  it("knows who was there at the start and who came while it recorded", () => {
    const { company, state, set } = setup({ "voice-1": ["alice", "bot-libby"] });
    set("voice-1", ["alice", "bob"]);
    state.recording = false;
    set("voice-1", ["bob"]);
    expect(company.who()).toBe("known");
    set("voice-1", ["mallory"]);
    expect(company.who()).toBe("strangers");
    // One person from the session is enough.
    set("voice-1", ["mallory", "alice"]);
    expect(company.who()).toBe("known");
  });

  it("takes the session's people after a restart, not whoever is there", () => {
    const { client, state } = setup({ "voice-1": ["mallory"] });
    state.recording = false;
    const company = trackSessionCompany(client as unknown as Client, "guild-1", {
      channelId: () => "voice-1",
      recording: () => state.recording,
      known: ["alice"],
      onChange: () => {},
    });
    expect(company.who()).toBe("strangers");
  });

  it("does not count bots, in the channel or in the session", () => {
    const { company, set } = setup({ "voice-1": ["alice", "bot-music"] });
    set("voice-1", ["bot-music", "bot-libby"]);
    expect(company.who()).toBe("empty");
  });

  it("follows the bot to another channel and the people there", () => {
    const { company, state, set } = setup({ "voice-1": ["alice"], "voice-2": ["carol"] });
    state.channelId = "voice-2";
    expect(company.who()).toBe("strangers");
    set("voice-2", ["carol"]);
    expect(company.who()).toBe("known");
  });

  it("counts everyone present once the session carries on", () => {
    const { company, state, set } = setup({ "voice-1": ["alice"] });
    state.recording = false;
    set("voice-1", ["alice", "dave"]);
    company.admit();
    set("voice-1", ["dave"]);
    expect(company.who()).toBe("known");
  });

  describe("after a new gateway session", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("admits nobody by a voice state event until the doubt is over", () => {
      const { company, set } = setup({ "voice-1": ["alice"] });
      company.doubt(1_000);
      set("voice-1", ["mallory"]);
      set("voice-1", ["mallory", "bot-libby"]);
      expect(company.who()).toBe("strangers");
      vi.advanceTimersByTime(1_000);
      set("voice-1", ["mallory"]);
      expect(company.who()).toBe("known");
    });

    it("admits everyone there with someone from the session", () => {
      const { company, set } = setup({ "voice-1": ["alice"] });
      company.doubt(1_000);
      set("voice-1", ["alice", "bob"]);
      set("voice-1", ["bob"]);
      expect(company.who()).toBe("known");
    });

    it("admits whoever is there when the doubt ends, while it records", () => {
      const { company, state, onChange, set } = setup({ "voice-1": ["alice"] });
      company.doubt(1_000);
      set("voice-1", ["bob"]);
      state.recording = false;
      vi.advanceTimersByTime(1_000);
      expect(company.knows("bob")).toBe(false);
      state.recording = true;
      company.doubt(1_000);
      vi.advanceTimersByTime(999);
      expect(company.knows("bob")).toBe(false);
      onChange.mockClear();
      vi.advanceTimersByTime(1);
      expect(company.knows("bob")).toBe(true);
      expect(onChange).toHaveBeenCalledOnce();
    });

    it("admits nobody early with the clock set forward, nor late with it set back", () => {
      for (const ms of [3_600_000, -3_600_000]) {
        const { company, set } = setup({ "voice-1": ["alice"] });
        company.doubt(1_000);
        vi.setSystemTime(Date.now() + ms);
        vi.advanceTimersByTime(999);
        set("voice-1", ["mallory"]);
        expect(company.who()).toBe("strangers");
        vi.advanceTimersByTime(1);
        expect(company.who()).toBe("known");
      }
    });

    // Node's timers and performance.now() don't run on the same clock.
    it("admits whoever is there though the timer fires a moment early", () => {
      const { company, set } = setup({ "voice-1": ["alice"] });
      company.doubt(1_000);
      set("voice-1", ["bob"]);
      const now = performance.now.bind(performance);
      const clock = vi.spyOn(performance, "now").mockImplementation(() => now() - 1);
      vi.advanceTimersByTime(1_000);
      clock.mockRestore();
      expect(company.knows("bob")).toBe(true);
    });

    it("admits nobody by the time once stopped", () => {
      const { company, set } = setup({ "voice-1": ["alice"] });
      company.doubt(1_000);
      set("voice-1", ["bob"]);
      company.stop();
      vi.advanceTimersByTime(1_000);
      expect(company.knows("bob")).toBe(false);
    });

    it("admits whoever comes once a check has passed", () => {
      const { company, set } = setup({ "voice-1": ["alice"] });
      company.doubt(1_000);
      company.admit();
      set("voice-1", ["bob"]);
      expect(company.who()).toBe("known");
    });
  });

  it("counts who came during a wait only once they are recorded", () => {
    const { company, state, set } = setup({ "voice-1": ["alice"] });
    state.recording = false;
    set("voice-1", ["mallory", "bot-music"]);
    company.noteOutsiders();
    expect(company.onlyOutsiders()).toBe(true);
    state.recording = true;
    set("voice-1", ["mallory", "alice", "bob"]);
    expect(company.onlyOutsiders()).toBe(false);
    company.admit();
    expect([company.knows("bob"), company.knows("mallory")]).toEqual([true, false]);
    company.recorded("mallory");
    expect(company.knows("mallory")).toBe(true);
    // Nobody else is met by that.
    company.recorded("carol");
    expect(company.knows("carol")).toBe(false);
    set("voice-1", []);
    expect(company.onlyOutsiders()).toBe(false);
  });

  it("stops listening once stopped", () => {
    const { client, company } = setup({ "voice-1": ["alice"] });
    company.stop();
    expect(client.listenerCount(Events.VoiceStateUpdate)).toBe(0);
  });
});
