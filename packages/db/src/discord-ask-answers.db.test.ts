import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { ASK_ANSWER_RETENTION_DAYS, isAskAnswer, recordAskAnswers } from "./discord-ask-answers.ts";
import { discordAskAnswers } from "./schema.ts";

describe("Ask Libby answers in Discord", () => {
  it("knows a recorded answer, read back fresh as after a restart", async () => {
    await recordAskAnswers(["100000000000000001", "100000000000000002"]);

    // Nothing is cached in memory: each lookup reads the table.
    expect(await isAskAnswer("100000000000000001")).toBe(true);
    expect(await isAskAnswer("100000000000000002")).toBe(true);
    expect(await isAskAnswer("100000000000000003")).toBe(false);
  });

  it("records an answer once, however often it is recorded", async () => {
    await recordAskAnswers(["100000000000000001"]);
    await recordAskAnswers(["100000000000000001"]);
    await recordAskAnswers([]);

    expect(await db.$count(discordAskAnswers)).toBe(1);
  });

  it("forgets answers past retention when new ones are recorded", async () => {
    await db.insert(discordAskAnswers).values([
      {
        messageId: "100000000000000001",
        createdAt: sql`now() - make_interval(days => ${ASK_ANSWER_RETENTION_DAYS + 1})`,
      },
      {
        messageId: "100000000000000002",
        createdAt: sql`now() - make_interval(days => ${ASK_ANSWER_RETENTION_DAYS - 1})`,
      },
    ]);

    await recordAskAnswers(["100000000000000003"]);

    expect(await isAskAnswer("100000000000000001")).toBe(false);
    expect(await isAskAnswer("100000000000000002")).toBe(true);
    expect(await isAskAnswer("100000000000000003")).toBe(true);
  });
});
