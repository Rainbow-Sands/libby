import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN,
  CAMPAIGN,
  DM,
  OUTSIDER,
  PLAYER,
  REMOVED,
  resetAccess,
  resetAccessQueries,
} from "../../../../../../../test/campaign-access.ts";
import { outcome, routeEvent } from "../../../../../../../test/route.ts";

const EDIT = "88888888-8888-4888-8888-888888888888";

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../../../../../../test/campaign-access.ts");
  return {
    WorldEditError: actual.WorldEditError,
    getCampaignAccess: accessQueries.getCampaignAccess,
    undoWorldEdit: vi.fn(async () => ({ removedPages: [] })),
  };
});

const { POST } = await import("./+server.ts");
const { undoWorldEdit, WorldEditError } = await import("@rainbot/db");

async function undo(user: string | null) {
  const result = await outcome(() =>
    POST(routeEvent(POST, { user, params: { id: CAMPAIGN, editId: EDIT } }) as never),
  );
  if (result.kind !== "ok") return result;
  const response = result.value as Response;
  return { kind: "response", status: response.status, body: await response.json() };
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.mocked(undoWorldEdit).mockReset().mockResolvedValue({ removedPages: [] });
});

describe("POST /campaigns/[id]/world/edits/[editId]/undo", () => {
  // Asking Libby is the only way to edit the world, so any member may undo.
  it.each([DM, PLAYER, ADMIN])("undoes an edit for %s", async (user) => {
    expect(await undo(user)).toEqual({
      kind: "response",
      status: 200,
      body: { ok: true, removedPages: [] },
    });
    expect(undoWorldEdit).toHaveBeenCalledWith(CAMPAIGN, EDIT, user);
  });

  it("names the pages the undo deleted, with where each came from", async () => {
    vi.mocked(undoWorldEdit).mockResolvedValue({
      removedPages: [{ slug: "gorm", source: "marla-ven" }],
    });
    expect(await undo(PLAYER)).toEqual({
      kind: "response",
      status: 200,
      body: { ok: true, removedPages: [{ slug: "gorm", source: "marla-ven" }] },
    });
  });

  it.each([OUTSIDER, REMOVED])("refuses %s without touching the world", async (user) => {
    expect(await undo(user)).toMatchObject({ kind: "error", status: 403 });
    expect(undoWorldEdit).not.toHaveBeenCalled();
  });

  it("needs a login", async () => {
    expect(await undo(null)).toMatchObject({ kind: "error", status: 401 });
    expect(undoWorldEdit).not.toHaveBeenCalled();
  });

  it("explains why an edit can't be undone", async () => {
    vi.mocked(undoWorldEdit).mockRejectedValue(
      new WorldEditError("Later changes depend on this edit."),
    );
    expect(await undo(PLAYER)).toEqual({
      kind: "response",
      status: 409,
      body: { error: "Later changes depend on this edit." },
    });
  });

  it("lets an unexpected failure through to the error page", async () => {
    vi.mocked(undoWorldEdit).mockRejectedValue(new Error("connection reset"));
    await expect(undo(PLAYER)).rejects.toThrow("connection reset");
  });
});
