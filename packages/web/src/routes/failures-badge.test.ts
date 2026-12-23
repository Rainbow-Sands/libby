import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ countOpenSessionProblems: vi.fn(), isAdmin: vi.fn() }));
const storage = vi.hoisted(() => ({ sharedBucketName: vi.fn((): string | null => null) }));
vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/storage", () => storage);
vi.mock("$lib/server/billing", () => ({ billing: null }));
vi.mock("$lib/server/env", () => ({ DEV_LOGIN: false }));

const { load } = await import("./+layout.server.ts");

async function badge(): Promise<number> {
  const data = await load({ locals: { user: { id: "user-1" }, timeZone: null } } as never);
  return (data as { openFailures: number }).openFailures;
}

beforeEach(() => {
  db.countOpenSessionProblems.mockResolvedValue(2);
  db.isAdmin.mockResolvedValue(true);
  storage.sharedBucketName.mockReturnValue(null);
});

describe("the badge on the Admin link", () => {
  it("counts the warning about one bucket for everything", async () => {
    expect(await badge()).toBe(2);
    storage.sharedBucketName.mockReturnValue("libby-files");
    expect(await badge()).toBe(3);
  });

  it("tells nobody but site admins", async () => {
    db.isAdmin.mockResolvedValue(false);
    storage.sharedBucketName.mockReturnValue("libby-files");
    expect(await badge()).toBe(0);
  });
});
