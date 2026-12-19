import { beforeEach, describe, expect, it } from "vitest";
import { getAiBusy, listAiBusy, updateAiBusy, type AiBusy } from "./ai-busy.ts";
import { db } from "./client.ts";
import { aiProviders } from "./schema.ts";

const T0 = new Date("2026-12-18T20:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
let providerId: string;

function strike(current: AiBusy | null, seconds: number): AiBusy {
  return {
    providerId,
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
    expect(await getAiBusy(providerId)).toBeNull();

    const before = await updateAiBusy(providerId, (current) => ({
      next: strike(current, 0),
      result: current,
    }));
    expect(before).toBeNull();
    expect(await getAiBusy(providerId)).toEqual({
      providerId,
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

    await updateAiBusy(providerId, (current) => ({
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
    expect(await getAiBusy(providerId)).toMatchObject({
      strikes: 2,
      holds: 1,
      heldSince: at(3),
      busyUntil: at(18),
      releaseAt: at(18),
      queuedUntil: at(23),
    });
    expect(await listAiBusy()).toEqual([
      expect.objectContaining({ providerId, providerName: "llama-swap", strikes: 2 }),
    ]);

    const ended = await updateAiBusy(providerId, (current) => ({ next: null, result: current }));
    expect(ended).toMatchObject({ heldSince: at(3) });
    expect(await getAiBusy(providerId)).toBeNull();
    // Deleting a row that is not there is fine.
    expect(await updateAiBusy(providerId, () => ({ next: null, result: "none" }))).toBe("none");
  });

  it("applies changes from many workers one at a time, so every 429 counts", async () => {
    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        updateAiBusy(providerId, (current) => ({ next: strike(current, index), result: null })),
      ),
    );
    expect((await getAiBusy(providerId))?.strikes).toBe(12);
  });

  it("gives each turn to exactly one of the jobs that ask at once", async () => {
    await updateAiBusy(providerId, (current) => ({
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
        updateAiBusy(providerId, (current) => {
          const turn = current!.queuedUntil!;
          return {
            next: { ...current!, queuedUntil: new Date(turn.getTime() + 5000) },
            result: turn.getTime(),
          };
        }),
      ),
    );
    expect(new Set(turns).size).toBe(8);
    expect((await getAiBusy(providerId))?.queuedUntil).toEqual(at(55));
  });

  it("goes with its provider", async () => {
    await updateAiBusy(providerId, (current) => ({ next: strike(current, 0), result: null }));
    await db.delete(aiProviders);
    expect(await getAiBusy(providerId)).toBeNull();
  });
});
