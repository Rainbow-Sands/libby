import { drizzle } from "drizzle-orm/pg-proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";

// No Postgres runs in tests: this captures the UPDATE that updateAiProvider
// sends, to check when it clears the provider's last check. The CASE reads
// the row as it was before the update, so it compares old and new details.
const fake = vi.hoisted(() => ({
  db: null as unknown,
  sent: [] as { sql: string; params: unknown[] }[],
}));
vi.mock("./client.ts", () => ({
  get db() {
    return fake.db;
  },
}));

const { updateAiProvider } = await import("./ai-settings.ts");

const input = {
  name: "Local",
  kind: "openai-compatible" as const,
  baseUrl: "http://llama-swap:8080/v1",
  discoveredModels: ["qwen"],
  enabledModels: ["qwen"],
};

beforeEach(() => {
  process.env.SECRETS_KEY = "a-long-random-test-secret";
  fake.sent = [];
  fake.db = drizzle(async (sql, params) => {
    fake.sent.push({ sql, params });
    return { rows: [["provider-1"]] };
  });
});

function sent() {
  const [statement] = fake.sent;
  return statement!;
}

const CLEARS_WHEN = (key: string) =>
  `case when ("ai_providers"."kind" is distinct from $KIND
    or "ai_providers"."base_url" is distinct from $URL
    or ${key}) then null else "ai_providers"."checked_at" end`;

function normalize(statement: { sql: string; params: unknown[] }): string {
  return statement.sql.replace(/\$(\d+)/g, (_, n) => {
    const value = statement.params[Number(n) - 1];
    if (value === input.kind) return "$KIND";
    if (value === input.baseUrl) return "$URL";
    return `$${n}`;
  });
}

describe("updateAiProvider", () => {
  it("clears the last check only when the kind or base URL changes, keeping the key", async () => {
    expect(await updateAiProvider("provider-1", input)).toBe(true);
    expect(normalize(sent())).toContain(`"checked_at" = ${CLEARS_WHEN("false")}`);
    expect(normalize(sent())).toContain(`"check_error" = case when`);
    expect(sent().sql).not.toContain("api_key_ciphertext");
  });

  it("also clears it when a new key is given", async () => {
    await updateAiProvider("provider-1", { ...input, apiKey: "sk-new-5678" });
    expect(normalize(sent())).toContain(`"checked_at" = ${CLEARS_WHEN("true")}`);
  });

  it("also clears it when a saved key is removed", async () => {
    await updateAiProvider("provider-1", { ...input, apiKey: null });
    expect(normalize(sent())).toContain(
      `"checked_at" = ${CLEARS_WHEN(`"ai_providers"."api_key_ciphertext" is not null`)}`,
    );
  });

  it("records a passed test of the new details instead", async () => {
    const checkedAt = new Date("2026-12-18T12:00:00Z");
    await updateAiProvider(
      "provider-1",
      { ...input, apiKey: "sk-new-5678" },
      { checkedAt, models: ["qwen", "llama"] },
    );
    expect(sent().sql).not.toContain("case when");
    expect(sent().sql).toMatch(/"checked_at" = \$\d+, "check_error" = \$\d+/);
    expect(sent().params).toContain(checkedAt.toISOString());
    expect(sent().params).toContain(JSON.stringify(["qwen", "llama"]));
  });
});
