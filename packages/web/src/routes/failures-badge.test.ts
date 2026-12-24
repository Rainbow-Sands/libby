import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  countOpenSessionProblems: vi.fn(),
  isAdmin: vi.fn(),
  audioLimit: vi.fn((): { days: number | null; problem: unknown } => ({
    days: null,
    problem: null,
  })),
  audioLimitWarning: () => ({ title: "Audio limit", text: "Wrong." }),
  getDifferingAudioLimits: vi.fn(async (): Promise<unknown> => null),
}));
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

  it("counts what is wrong with AUDIO_KEEP_DAYS", async () => {
    db.audioLimit.mockReturnValue({ days: null, problem: { kind: "invalid", value: "x" } });
    expect(await badge()).toBe(3);
    db.getDifferingAudioLimits.mockResolvedValue([
      { service: "web", days: null },
      { service: "worker", days: 30 },
    ]);
    expect(await badge()).toBe(4);
  });

  it("tells nobody but site admins", async () => {
    db.isAdmin.mockResolvedValue(false);
    storage.sharedBucketName.mockReturnValue("libby-files");
    expect(await badge()).toBe(0);
  });
});
