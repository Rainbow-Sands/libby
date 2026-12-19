import { beforeEach, describe, expect, it } from "vitest";
import { getAiBusy, listAiBusy, updateAiBusy, type AiBusy } from "./ai-busy.ts";
import { db } from "./client.ts";
import { aiProviders } from "./schema.ts";

const T0 = new Date("2026-12-18T20:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
let providerId: string;

function strike(current: AiBusy | null, seconds: number, job: AiBusy["job"] = "recaps"): AiBusy {
  return {
    providerId,
    job,
    baseUrl: "http://gpu.local/v1",
    error: `429 at ${seconds}s`,
    strikes: (current?.strikes ?? 0) + 1,
    holds: current?.holds ?? 0,
    lastRejectedAt: at(seconds),
    heldSince: current?.heldSince ?? null,
    busyUntil: current?.busyUntil ?? null,
    releaseAt: current?.releaseAt ?? null,
    queuedUntil: current?.queuedUntil ?? null,
  };
}

beforeEach(async () => {
  const [row] = await db
    .insert(aiProviders)
    .values({ name: "llama-swap", kind: "openai-compatible", baseUrl: "http://gpu.local/v1" })
    .returning({ id: aiProviders.id });
  providerId = row!.id;
});

describe("a provider's busy row", () => {
  it("is written, read back with every column, and deleted", async () => {
    expect(await getAiBusy(providerId, "recaps")).toBeNull();

    const before = await updateAiBusy(providerId, "recaps", (current) => ({
      next: strike(current, 0),
      result: current,
    }));
    expect(before).toBeNull();
    expect(await getAiBusy(providerId, "recaps")).toEqual({
      providerId,
      job: "recaps",
      baseUrl: "http://gpu.local/v1",
      error: "429 at 0s",
      strikes: 1,
      holds: 0,
      lastRejectedAt: at(0),
      heldSince: null,
      busyUntil: null,
      releaseAt: null,
      queuedUntil: null,
    });

    await updateAiBusy(providerId, "recaps", (current) => ({
      next: {
        ...strike(current, 3),
        holds: 1,
        heldSince: at(3),
        busyUntil: at(18),
        releaseAt: at(18),
        queuedUntil: at(23),
      },
      result: null,
    }));
    expect(await getAiBusy(providerId, "recaps")).toMatchObject({
      strikes: 2,
      holds: 1,
      heldSince: at(3),
      busyUntil: at(18),
      releaseAt: at(18),
      queuedUntil: at(23),
    });
    expect(await listAiBusy()).toEqual([
      expect.objectContaining({
        providerId,
        job: "recaps",
        providerName: "llama-swap",
        strikes: 2,
      }),
    ]);

    const ended = await updateAiBusy(providerId, "recaps", (current) => ({
      next: null,
      result: current,
    }));
    expect(ended).toMatchObject({ heldSince: at(3) });
    expect(await getAiBusy(providerId, "recaps")).toBeNull();
    // Deleting a row that is not there is fine.
    expect(await updateAiBusy(providerId, "recaps", () => ({ next: null, result: "none" }))).toBe(
      "none",
    );
  });

  it("applies changes from many workers one at a time, so every 429 counts", async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        updateAiBusy(providerId, "recaps", (current) => ({
          next: strike(current, index),
          result: null,
        })),
      ),
    );
    expect((await getAiBusy(providerId, "recaps"))?.strikes).toBe(12);
  });

  it("gives each turn to exactly one of the jobs that ask at once", async () => {
    await updateAiBusy(providerId, "recaps", (current) => ({
      next: {
        ...strike(current, 0),
        heldSince: at(0),
        busyUntil: at(15),
        releaseAt: at(15),
        queuedUntil: at(15),
      },
      result: null,
    }));
    const turns = await Promise.all(
      Array.from({ length: 8 }, () =>
        updateAiBusy(providerId, "recaps", (current) => {
          const turn = current!.queuedUntil!;
          return {
            next: { ...current!, queuedUntil: new Date(turn.getTime() + 5000) },
            result: turn.getTime(),
          };
        }),
      ),
    );
    expect(new Set(turns).size).toBe(8);
    expect((await getAiBusy(providerId, "recaps"))?.queuedUntil).toEqual(at(55));
  });

  it("is kept per job, so 429s to one job's requests never hold or clear the other's", async () => {
    await updateAiBusy(providerId, "transcription", (current) => ({
      next: { ...strike(current, 0, "transcription"), heldSince: at(0), busyUntil: at(15) },
      result: null,
    }));

    // Recaps on the same provider see no busy row of theirs.
    expect(await getAiBusy(providerId, "recaps")).toBeNull();
    const seen = await updateAiBusy(providerId, "recaps", (current) => ({
      next: strike(current, 5),
      result: current,
    }));
    expect(seen).toBeNull();

    // Clearing recaps' strike leaves transcription's hold.
    await updateAiBusy(providerId, "recaps", () => ({ next: null, result: null }));
    expect(await getAiBusy(providerId, "transcription")).toMatchObject({
      job: "transcription",
      error: "429 at 0s",
      heldSince: at(0),
    });
    expect(await listAiBusy()).toEqual([
      expect.objectContaining({ providerId, job: "transcription" }),
    ]);
  });

  it("goes with its provider", async () => {
    await updateAiBusy(providerId, "recaps", (current) => ({
      next: strike(current, 0),
      result: null,
    }));
    await db.delete(aiProviders);
    expect(await getAiBusy(providerId, "recaps")).toBeNull();
  });
});
