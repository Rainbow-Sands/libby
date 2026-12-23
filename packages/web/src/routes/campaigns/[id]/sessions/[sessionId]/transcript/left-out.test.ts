import { beforeEach, expect, it, vi } from "vitest";
import {
  CAMPAIGN,
  PLAYER,
  resetAccess,
  resetAccessQueries,
} from "../../../../../../test/campaign-access.ts";
import { outcome, routeEvent } from "../../../../../../test/route.ts";

// A finished transcript in which a voice since left out in Who's who spoke
// first: neither endpoint sends anything of it, and the times stay.

const SESSION = "55555555-5555-4555-8555-555555555555";
const leftOut = vi.hoisted(() => ({ clips: [] as string[] }));

vi.mock("@rainbot/db", async (importOriginal) => {
  const { accessQueries, CAMPAIGN: campaign } =
    await import("../../../../../../test/campaign-access.ts");
  return {
    ...(await importOriginal<typeof import("@rainbot/db")>()),
    ...accessQueries,
    getSessionDetail: vi.fn(async (id: string) => ({
      id,
      campaignId: campaign,
      transcriptArtifact: { id: "artifact-1", sha256: "d".repeat(64) },
    })),
    getCampaignCast: vi.fn(async () => []),
    getLeftOutClips: vi.fn(async ([id]: string[]) => new Map([[id, new Set(leftOut.clips)]])),
  };
});
vi.mock("@rainbot/storage", () => ({
  loadTranscriptArtifact: async () => ({
    segments: [
      ["mae", "00", "guest:Mae", "A secret door."],
      ["gm", "30", "guest:Gm", "The door opens."],
    ].map(([segmentId, second, userId, text]) => ({
      segmentId,
      timestamp: `2026-12-01T20:00:${second}.000Z`,
      userId,
      username: userId!.slice(6),
      text,
      noSpeechProb: 0,
      whisper: null,
    })),
  }),
}));

const endpoints = {
  lines: (await import("./lines/+server.ts")).GET,
  search: (await import("./search/+server.ts")).GET,
};

async function read(name: keyof typeof endpoints, query: string) {
  const event = routeEvent(endpoints[name] as never, {
    user: PLAYER,
    url: `http://localhost/campaigns/${CAMPAIGN}/sessions/${SESSION}/transcript/${name}?${query}`,
    params: { id: CAMPAIGN, sessionId: SESSION },
  });
  const result = await outcome(() => endpoints[name](event as never));
  if (result.kind !== "ok") throw new Error(JSON.stringify(result));
  return JSON.stringify(await (result.value as Response).json());
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  leftOut.clips = [];
});

it("sends every line while nobody is left out", async () => {
  expect(await read("lines", "")).toContain("A secret door.");
  expect(JSON.parse(await read("search", "q=door"))).toMatchObject({ total: 2 });
});

it("sends no line, name or count of a voice left out, and keeps the times", async () => {
  leftOut.clips = ["mae"];
  const lines = await read("lines", "");
  expect(lines).toContain("The door opens.");
  expect(lines).not.toMatch(/secret|Mae/);
  expect(JSON.parse(lines)).toMatchObject({
    startedAt: "2026-12-01T20:00:00.000Z",
    durationSeconds: 30,
  });
  const found = await read("search", "q=door");
  expect(found).not.toMatch(/secret|Mae/);
  expect(JSON.parse(found)).toMatchObject({ total: 1, matches: [{ seconds: 30 }] });
  expect(JSON.parse(await read("search", "q=secret"))).toMatchObject({ total: 0 });
});
