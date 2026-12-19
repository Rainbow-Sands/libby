import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";

// No Postgres runs in tests: this captures the SELECT that
// listEarlierSessionTitles sends and answers it with canned rows.
const fake = vi.hoisted(() => ({
  db: null as unknown,
  sent: [] as { sql: string; params: unknown[] }[],
  rows: [] as unknown[][],
}));
vi.mock("./client.ts", () => ({
  get db() {
    return fake.db;
  },
}));

const { listEarlierSessionTitles, EARLIER_TITLES_LIMIT } = await import("./queries.ts");

beforeEach(() => {
  fake.sent = [];
  fake.rows = [];
  fake.db = drizzle(async (sql, params) => {
    fake.sent.push({ sql, params });
    return { rows: fake.rows };
  });
});

describe("listEarlierSessionTitles", () => {
  it("reads titled sessions of the same campaign that started earlier, newest first, in one statement", async () => {
    fake.rows = [["The Lantern in the Fog"], ["Arrival"]];
    expect(await listEarlierSessionTitles("session-2")).toEqual([
      "The Lantern in the Fog",
      "Arrival",
    ]);
    expect(fake.sent).toHaveLength(1);
    const [{ sql, params }] = fake.sent;
    expect(sql).toContain(`"sessions"."campaign_id" = "current_session"."campaign_id"`);
    expect(sql).toContain(`"sessions"."started_at" < "current_session"."started_at"`);
    expect(sql).toContain(`"sessions"."title" is not null`);
    expect(sql).toContain(`order by "sessions"."started_at" desc`);
    expect(params).toEqual(["session-2", EARLIER_TITLES_LIMIT]);
  });

  it("takes a smaller limit", async () => {
    await listEarlierSessionTitles("session-2", 2);
    expect(fake.sent[0].params).toEqual(["session-2", 2]);
  });
});
