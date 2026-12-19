import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { listEarlierSessionTitles } from "./queries.ts";
import { sessions } from "./schema.ts";
import { createCampaign } from "./testing/fixtures.ts";

async function addSession(
  campaignId: string,
  id: string,
  day: number,
  title: string | null,
): Promise<void> {
  await db.insert(sessions).values({
    id,
    campaignId,
    title,
    channelId: "channel-1",
    sessionDir: `/media/${id}`,
    status: "done",
    startedAt: new Date(Date.UTC(2026, 0, day, 19)),
  });
}

describe("listEarlierSessionTitles", () => {
  it("lists the five newest titles of the campaign's earlier sessions, newest first", async () => {
    const campaignId = await createCampaign();
    const other = await createCampaign();
    for (let day = 1; day <= 7; day++) await addSession(campaignId, `t-${day}`, day, `Day ${day}`);
    await addSession(campaignId, "t-untitled", 8, null);
    await addSession(campaignId, "t-current", 9, "Current");
    await addSession(campaignId, "t-later", 10, "Later");
    await addSession(other, "t-other", 8, "Another campaign");

    expect(await listEarlierSessionTitles("t-current")).toEqual([
      "Day 7",
      "Day 6",
      "Day 5",
      "Day 4",
      "Day 3",
    ]);
    expect(await listEarlierSessionTitles("t-current", 2)).toEqual(["Day 7", "Day 6"]);
  });

  it("is empty for a campaign's first session and an unknown one", async () => {
    const campaignId = await createCampaign();
    await addSession(campaignId, "t-first", 1, "First");
    expect(await listEarlierSessionTitles("t-first")).toEqual([]);
    expect(await listEarlierSessionTitles("t-missing")).toEqual([]);
  });
});
