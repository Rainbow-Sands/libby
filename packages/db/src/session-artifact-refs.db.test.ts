import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { getSessionArtifactRefs } from "./queries.ts";
import { sessionArtifacts, sessions } from "./schema.ts";
import { createCampaign } from "./testing/fixtures.ts";

async function addSession(campaignId: string, id: string): Promise<void> {
  await db.insert(sessions).values({
    id,
    campaignId,
    channelId: "channel-1",
    sessionDir: `/media/${id}`,
    status: "done",
  });
}

async function addArtifact(
  sessionId: string,
  kind: "transcript" | "session_ledger" | "detailed_record",
  objectKey: string,
  isCurrent = true,
): Promise<void> {
  await db.insert(sessionArtifacts).values({
    sessionId,
    kind,
    bucket: "artifacts",
    objectKey,
    contentType: "application/json",
    byteSize: 2,
    sha256: "0".repeat(64),
    isCurrent,
  });
}

describe("getSessionArtifactRefs", () => {
  it("reads several sessions' current artifacts in one go, within one campaign", async () => {
    const campaignId = await createCampaign();
    const other = await createCampaign();
    await addSession(campaignId, "a-1");
    await addSession(campaignId, "a-2");
    await addSession(campaignId, "a-3");
    await addSession(other, "b-1");
    await addArtifact("a-1", "transcript", "a-1/old.json", false);
    await addArtifact("a-1", "transcript", "a-1/transcript.json");
    await addArtifact("a-1", "session_ledger", "a-1/ledger.json");
    await addArtifact("a-2", "detailed_record", "a-2/record.md");
    await addArtifact("b-1", "transcript", "b-1/transcript.json");

    const refs = await getSessionArtifactRefs(campaignId, ["a-1", "a-2", "a-3", "b-1", "nope"]);

    expect([...refs.keys()].toSorted()).toEqual(["a-1", "a-2", "a-3"]);
    expect(refs.get("a-1")?.transcriptArtifact?.objectKey).toBe("a-1/transcript.json");
    expect(refs.get("a-1")?.ledgerArtifact?.objectKey).toBe("a-1/ledger.json");
    expect(refs.get("a-1")?.detailedRecordArtifact).toBeNull();
    expect(refs.get("a-2")).toMatchObject({
      transcriptArtifact: null,
      ledgerArtifact: null,
      detailedRecordArtifact: { kind: "detailed_record", objectKey: "a-2/record.md" },
    });
    expect(refs.get("a-3")).toEqual({
      transcriptArtifact: null,
      detailedRecordArtifact: null,
      ledgerArtifact: null,
      notesWithheld: false,
    });
  });

  it("asks nothing for no sessions", async () => {
    expect((await getSessionArtifactRefs(await createCampaign(), [])).size).toBe(0);
  });
});
