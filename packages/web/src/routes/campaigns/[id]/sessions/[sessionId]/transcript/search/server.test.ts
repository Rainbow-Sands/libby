import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptLine } from "@rainbot/db";
import {
  CAMPAIGN,
  PLAYER,
  resetAccess,
  resetAccessQueries,
} from "../../../../../../../test/campaign-access.ts";
import { outcome, routeEvent } from "../../../../../../../test/route.ts";

const SESSION = "55555555-5555-4555-8555-555555555555";

// 2,500 lines, one a second, every one of them mentioning a door: more
// matches than the route sends at once.
const LINES: TranscriptLine[] = Array.from({ length: 2500 }, (_, index) => ({
  id: `seg-${String(index).padStart(5, "0")}:0000`,
  timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
  userId: PLAYER,
  speaker: PLAYER,
  characterName: null,
  text: `the door, again (${index})`,
}));

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries, CAMPAIGN: campaign } =
    await import("../../../../../../../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    getSessionDetail: vi.fn(async (id: string) => ({
      id,
      campaignId: campaign,
      transcriptArtifact: null,
    })),
    listTranscribedSegments: vi.fn(async () => ({ segments: LINES, latestTranscribedAt: null })),
    // The test's segments are already lines.
    transcriptLines: (segments: unknown[]) => segments,
  };
});

const { GET } = await import("./+server.ts");
const { transcriptLineKey } = await import("@rainbot/db");

async function search(params: Record<string, string>) {
  const url = new URL(
    `http://localhost/campaigns/${CAMPAIGN}/sessions/${SESSION}/transcript/search`,
  );
  url.searchParams.set("q", "door");
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const event = routeEvent(GET, {
    user: PLAYER,
    url: url.href,
    params: { id: CAMPAIGN, sessionId: SESSION },
  });
  const result = await outcome(() => GET(event as never));
  if (result.kind !== "ok") throw new Error(`expected matches, got ${JSON.stringify(result)}`);
  const body = (await (result.value as Response).json()) as {
    matches: { key: string }[];
    total: number;
    offset: number;
    current: number;
  };
  return { ...body, first: body.matches[0]?.key, count: body.matches.length };
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
});

describe("transcript search chunks", () => {
  it("sends the first 1,000 matches and counts them all", async () => {
    expect(await search({})).toMatchObject({
      total: 2500,
      offset: 0,
      current: 0,
      count: 1000,
      first: transcriptLineKey(LINES[0]),
    });
  });

  it("sends the chunk from a match number", async () => {
    expect(await search({ offset: "1500" })).toMatchObject({
      offset: 1500,
      current: 1500,
      count: 1000,
      first: transcriptLineKey(LINES[1500]),
    });
    expect(await search({ offset: "2400" })).toMatchObject({ offset: 2400, count: 100 });
  });

  it("starts from the first match for an offset that isn't a match number", async () => {
    for (const offset of ["abc", "-5", "2.5", "", "Infinity", "0x10", "1e3", " 7", "99999"]) {
      expect(await search({ offset }), offset).toMatchObject({
        offset: 0,
        current: 0,
        count: 1000,
      });
    }
  });

  it("goes to the first match from a line's key, in a chunk around it", async () => {
    expect(await search({ from: transcriptLineKey(LINES[2000]) })).toMatchObject({
      current: 2000,
      offset: 1500,
      count: 1000,
    });
    // Near the end, the chunk is the last 1,000.
    expect(await search({ from: transcriptLineKey(LINES[2490]) })).toMatchObject({
      current: 2490,
      offset: 1500,
    });
    // `from` wins over `offset`.
    expect(await search({ from: transcriptLineKey(LINES[100]), offset: "2000" })).toMatchObject({
      current: 100,
      offset: 0,
    });
  });

  it("goes to the first match for a key past the last or one that isn't a key", async () => {
    for (const from of ["", "zzzz", "not a key", "9999-12-31T23:59:59.000Z|x", "<script>"]) {
      const result = await search({ from });
      expect(result, from).toMatchObject({ total: 2500, count: 1000 });
      expect(result.matches[result.current - result.offset].key, from).toBe(
        transcriptLineKey(
          LINES.find((line) => transcriptLineKey(line).localeCompare(from) >= 0) ?? LINES[0],
        ),
      );
    }
  });
});
