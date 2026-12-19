import { describe, expect, it } from "vitest";
import type { WorldSession } from "@rainbot/db";
import {
  buildCampaignSystem,
  campaignChatSystem,
  campaignReadTools,
  type CampaignChatMaterial,
  type ChatSurface,
  type ChatTimes,
} from "./campaign-chat.ts";

describe("campaignChatSystem", () => {
  it("never suggests replaceInRecaps for a misspelling", () => {
    const sentences = campaignChatSystem("web").split(/(?<=\.)\s/);
    const misspellings = sentences.filter(
      (sentence) => /replaceInRecaps/.test(sentence) && /misspel/i.test(sentence),
    );
    expect(misspellings.length).toBeGreaterThan(0);
    for (const sentence of misspellings)
      expect(sentence).toMatch(/never replaceInRecaps|Do not add/);
  });

  // correctSpelling keeps the old spelling as another name on purpose, and
  // Libby reads other names on every surface, not only when proposing.
  it.each(["web", "discord"] as const)("leaves kept other names alone on %s", (surface) => {
    const prompt = campaignChatSystem(surface);
    const answering = prompt.slice(0, prompt.indexOf("## ", prompt.indexOf("## Answering") + 1));
    expect(answering).toMatch(/other names .* kept on purpose, including earlier spellings/);
    expect(answering).toMatch(/never mistakes or leftovers/);
    expect(answering).toMatch(/do not offer to remove or change them unless someone asks/);
  });
});

// Session 2 started on Dec 19 at 10:42 p.m. in St. John's, already Dec 20 in UTC.
const material = (times: ChatTimes): CampaignChatMaterial => ({
  campaignName: "The Mirrorways",
  cast: [],
  sessions: [
    {
      id: "s2",
      number: 2,
      title: "The Glass Door",
      startedAt: new Date("2026-12-20T02:12:00Z"),
    } as WorldSession,
  ],
  world: [],
  corrections: [],
  times,
});

describe("session times in the prompt", () => {
  const prompt = (times: ChatTimes, surface: ChatSurface = "web") =>
    buildCampaignSystem(material(times), surface).content as string;

  it("gives the asker's own day and time on the web", () => {
    const content = prompt({ timeZone: "America/St_Johns" });
    expect(content).toContain("- Session 2 [s2] Dec 19, 2026, 10:42 p.m.: The Glass Door");
    expect(content).toContain("in the person's time zone, America/St_Johns");
    expect(content).not.toContain("2026-12-20");
  });

  it("says UTC when the asker's zone is UTC", () => {
    expect(prompt({ timeZone: "UTC" })).toContain("- Session 2 [s2] Dec 20, 2026, 2:12 a.m.:");
  });

  it("gives Discord timestamps, which each reader sees in their own zone", () => {
    const content = prompt("discord", "discord");
    expect(content).toContain(`- Session 2 [s2] <t:${Date.UTC(2026, 11, 20, 2, 12) / 1000}:f>:`);
    expect(content).toMatch(/played in real life, copy that session's timestamp exactly/);
    expect(content).toMatch(/Never make up or change a timestamp/);
    // Transcript citations and in-world dates are still Libby's to give.
    expect(content).toContain('Transcript "[h:mm:ss]" markers are elapsed time');
    expect(content).not.toMatch(/never write a date or time/i);
    expect(content).not.toMatch(/Dec 2\d, 2026/);
  });

  it("uses the same times when a tool reads a session", async () => {
    const session = material({ timeZone: "America/St_Johns" }).sessions[0]!;
    const tools = campaignReadTools({
      campaignId: "c",
      sessions: [session],
      cast: [],
      times: { timeZone: "America/St_Johns" },
      loadSession: async () => ({
        session,
        recap: "They found the door.",
        recapSections: null,
        ledger: null,
        detailedRecord: null,
        transcript: null,
      }),
    });
    const read = await tools.readSession.execute!({ session: "2" }, {
      toolCallId: "t",
      messages: [],
      context: {},
    } as never);
    expect(read).toContain("Dec 19, 2026, 10:42 p.m.");
  });
});
