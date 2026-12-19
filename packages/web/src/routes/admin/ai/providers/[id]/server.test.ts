import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiProviderConnection } from "@rainbot/db";

// The database and the provider call are replaced. This checks what a save
// tells updateAiProvider: which key counts as a change, and whether a passed
// test of the saved details comes with it. The SQL that clears the last check
// is covered in @rainbot/db's ai-settings tests.
const state = vi.hoisted(() => ({ saved: null as AiProviderConnection | null }));

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  return {
    AI_PROVIDER_KINDS: actual.AI_PROVIDER_KINDS,
    getAiProviderConnection: vi.fn(async () => state.saved),
    updateAiProvider: vi.fn(async () => true),
    createAiProvider: vi.fn(async () => "new-id"),
    recordAiProviderCheck: vi.fn(async () => {}),
    deleteAiProvider: vi.fn(),
    getAiProvider: vi.fn(),
  };
});
vi.mock("@rainbot/worker/ai", () => ({
  listProviderModels: vi.fn(async () => ["qwen", "llama"]),
}));
vi.mock("$lib/server/admin", () => ({
  requireAdmin: vi.fn(async () => "admin-1"),
  requireAdminPage: vi.fn(),
}));

const { actions } = await import("./+page.server.ts");
const { recordAiProviderCheck, updateAiProvider } = await import("@rainbot/db");

const ID = "11111111-1111-4111-8111-111111111111";

const saved: AiProviderConnection = {
  id: ID,
  name: "Local",
  kind: "openai-compatible",
  baseUrl: "http://llama-swap:8080/v1",
  apiKey: "sk-saved-1234",
  updatedAt: new Date("2026-12-01T00:00:00Z"),
};

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  const all = { name: "Local", kind: saved.kind, baseUrl: saved.baseUrl!, apiKey: "", ...fields };
  for (const [key, value] of Object.entries(all)) data.set(key, value);
  return data;
}

async function run(action: "test" | "save", fields: Record<string, string> = {}) {
  const event = {
    params: { id: ID },
    locals: { user: { id: "admin-1" } },
    request: new Request("http://localhost/admin/ai/providers/x", {
      method: "POST",
      body: form(fields),
    }),
  } as unknown as Parameters<NonNullable<typeof actions.save>>[0];
  try {
    return await actions[action]!(event);
  } catch (thrown) {
    // A successful save redirects back to the admin page.
    if ((thrown as { status?: number }).status === 303) return "redirected";
    throw thrown;
  }
}

function savedWith() {
  const calls = vi.mocked(updateAiProvider).mock.calls;
  const [, input, passed] = calls.at(-1)!;
  return { apiKey: input.apiKey, passed };
}

beforeEach(() => {
  state.saved = { ...saved };
  vi.mocked(updateAiProvider).mockClear();
  vi.mocked(recordAiProviderCheck).mockClear();
});

describe("saving a provider", () => {
  it("keeps the saved key when the key field is blank", async () => {
    expect(await run("save", { name: "Renamed" })).toBe("redirected");
    expect(savedWith()).toEqual({ apiKey: undefined, passed: null });
  });

  it("doesn't count retyping the saved key as a new key", async () => {
    await run("save", { apiKey: saved.apiKey! });
    expect(savedWith()).toEqual({ apiKey: undefined, passed: null });
  });

  it("saves a new key without a test, so the last check is cleared", async () => {
    await run("save", { apiKey: "sk-new-5678" });
    expect(savedWith()).toEqual({ apiKey: "sk-new-5678", passed: null });
  });

  it("removes the key without a test", async () => {
    await run("save", { removeKey: "on" });
    expect(savedWith()).toEqual({ apiKey: null, passed: null });
  });

  it("brings a passed test of the new details along with the save", async () => {
    const details = { baseUrl: "http://elsewhere:8080/v1", apiKey: "sk-new-5678" };
    await run("test", details);
    // A test of other details than the saved ones isn't recorded on its own.
    expect(recordAiProviderCheck).not.toHaveBeenCalled();
    await run("save", details);
    expect(savedWith()).toEqual({
      apiKey: "sk-new-5678",
      passed: { checkedAt: expect.any(Date), models: ["qwen", "llama"] },
    });
  });

  it("doesn't bring a test of other details", async () => {
    await run("test", { baseUrl: "http://elsewhere:8080/v1" });
    await run("save", { baseUrl: "http://third:8080/v1" });
    expect(savedWith().passed).toBeNull();
  });
});

describe("testing a provider", () => {
  it("records the result when the details are the saved ones", async () => {
    await run("test", { apiKey: saved.apiKey! });
    expect(recordAiProviderCheck).toHaveBeenCalledWith(
      ID,
      { models: ["qwen", "llama"] },
      expect.any(Date),
    );
  });

  it("doesn't record a test without the saved key on the saved provider", async () => {
    await run("test", { removeKey: "on" });
    expect(recordAiProviderCheck).not.toHaveBeenCalled();
  });
});
