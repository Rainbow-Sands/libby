import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  beginAiOutage,
  claimAiOutageProbe,
  endAiOutage,
  getAiOutage,
  listAiOutages,
  markAiOutageAnswered,
} from "./ai-outages.ts";
import { db } from "./client.ts";
import { aiProviders } from "./schema.ts";

const T0 = new Date("2026-12-18T20:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
let providerId: string;

async function begin(
  seconds: number,
  baseUrl = "http://gpu.local/v1",
  job: "transcription" | "recaps" | "diarization" = "recaps",
) {
  return beginAiOutage({
    providerId,
    job,
    baseUrl,
    error: `refused at ${seconds}s`,
    startedAt: at(seconds),
    nextProbeAt: at(seconds + 30),
  });
}

beforeEach(async () => {
  const [row] = await db
    .insert(aiProviders)
    .values({ name: "Home GPU", kind: "openai-compatible", baseUrl: "http://gpu.local/v1" })
    .returning({ id: aiProviders.id });
  providerId = row!.id;
});

describe("a provider outage", () => {
  it("begins once, however many jobs report it", async () => {
    const results = await Promise.all([begin(0), begin(0), begin(1)]);

    expect(results.filter((result) => result.began)).toHaveLength(1);
    expect(await getAiOutage(providerId, "recaps")).toMatchObject({
      baseUrl: "http://gpu.local/v1",
      probes: 0,
      answeredAt: null,
    });
    expect(await listAiOutages()).toEqual([
      expect.objectContaining({
        providerId,
        job: "recaps",
        providerName: "Home GPU",
        probes: 0,
        probeStartedAt: null,
        answeredAt: null,
      }),
    ]);
  });

  it("lets one worker claim each probe", async () => {
    await begin(0);

    const claims = await Promise.all(
      [0, 1, 2].map(() => claimAiOutageProbe(providerId, "recaps", 0, at(30), at(90))),
    );

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await getAiOutage(providerId, "recaps")).toMatchObject({
      probes: 1,
      nextProbeAt: at(90),
      probeStartedAt: at(30),
    });
    // Not due yet, and a stale probe count loses too.
    expect(await claimAiOutageProbe(providerId, "recaps", 1, at(60), at(180))).toBe(false);
    expect(await claimAiOutageProbe(providerId, "recaps", 0, at(90), at(180))).toBe(false);
  });

  it("goes back to down, keeping its start and backoff, when a probe answered but requests fail", async () => {
    await begin(0);
    await claimAiOutageProbe(providerId, "recaps", 0, at(30), at(90));
    await markAiOutageAnswered(providerId, "recaps", at(31));
    expect((await getAiOutage(providerId, "recaps"))?.answeredAt).toEqual(at(31));
    expect(await listAiOutages()).toEqual([
      expect.objectContaining({ probeStartedAt: at(30), answeredAt: at(31) }),
    ]);

    const again = await begin(40);

    expect(again.began).toBe(false);
    expect(again.outage).toMatchObject({
      startedAt: T0,
      probes: 1,
      nextProbeAt: at(90),
      answeredAt: null,
      error: "refused at 0s",
    });
  });

  it("starts over for a provider an admin moved", async () => {
    await begin(0);
    await claimAiOutageProbe(providerId, "recaps", 0, at(30), at(90));

    const moved = await begin(50, "http://new-gpu.local/v1");

    expect(moved.outage).toMatchObject({
      baseUrl: "http://new-gpu.local/v1",
      startedAt: at(50),
      probes: 0,
      probeStartedAt: null,
    });
  });

  it("ends once, for the first request that gets an answer", async () => {
    await begin(0);

    const ends = await Promise.all([
      endAiOutage(providerId, "recaps"),
      endAiOutage(providerId, "recaps"),
    ]);

    expect(ends.filter((startedAt) => startedAt !== null)).toEqual([T0]);
    expect(await getAiOutage(providerId, "recaps")).toBeNull();
  });

  it("is kept per job, so one job's outage never holds, probes for or ends the other's", async () => {
    await begin(0, "http://gpu.local/v1", "transcription");

    // Transcription's outage says nothing about recaps on the same provider.
    expect(await getAiOutage(providerId, "recaps")).toBeNull();
    expect(await getAiOutage(providerId, "transcription")).toMatchObject({
      job: "transcription",
      error: "refused at 0s",
    });

    // Recaps then fail too: their own outage begins, with their own error.
    const recaps = await begin(20);
    expect(recaps.began).toBe(true);
    expect(recaps.outage).toMatchObject({
      job: "recaps",
      error: "refused at 20s",
      startedAt: at(20),
    });

    // A recaps probe and its answer touch only the recaps outage.
    expect(await claimAiOutageProbe(providerId, "recaps", 0, at(50), at(110))).toBe(true);
    await markAiOutageAnswered(providerId, "recaps", at(51));
    expect(await getAiOutage(providerId, "transcription")).toMatchObject({
      probes: 0,
      probeStartedAt: null,
      answeredAt: null,
    });

    // Ending recaps' outage leaves transcription's.
    expect(await endAiOutage(providerId, "recaps")).toEqual(at(20));
    expect(await getAiOutage(providerId, "recaps")).toBeNull();
    expect(await listAiOutages()).toEqual([
      expect.objectContaining({ providerId, job: "transcription", error: "refused at 0s" }),
    ]);

    // Speaker detection gets a row of its own too.
    expect((await begin(30, "http://gpu.local/v1", "diarization")).began).toBe(true);
    expect((await listAiOutages()).map((outage) => outage.job)).toEqual([
      "transcription",
      "diarization",
    ]);
  });

  it("goes with its provider", async () => {
    await begin(0);

    await db.delete(aiProviders).where(eq(aiProviders.id, providerId));

    expect(await listAiOutages()).toEqual([]);
  });
});
