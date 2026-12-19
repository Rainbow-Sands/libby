import { beforeEach, describe, expect, it, vi } from "vitest";
import { outcome, routeEvent } from "../../../../../../../test/route.ts";

vi.mock("@rainbot/db", () => ({ cancelWorldEditProposal: vi.fn(async () => {}) }));

const { DELETE } = await import("./+server.ts");
const db = await import("@rainbot/db");

const CAMPAIGN = "11111111-1111-4111-8111-111111111111";
const PROPOSAL = "77777777-7777-4777-8777-777777777777";

function cancel(user: string | null, proposalId = PROPOSAL) {
  return outcome(() =>
    DELETE(routeEvent(DELETE, { user, params: { id: CAMPAIGN, proposalId } }) as never),
  );
}

beforeEach(() => vi.clearAllMocks());

describe("DELETE /campaigns/[id]/world/edits/proposals/[proposalId]", () => {
  it("cancels the person's own proposal", async () => {
    const result = await cancel("1001");
    expect((result as { value: Response }).value.status).toBe(204);
    expect(db.cancelWorldEditProposal).toHaveBeenCalledExactlyOnceWith(CAMPAIGN, "1001", PROPOSAL);
  });

  it("needs a login", async () => {
    expect(await cancel(null)).toMatchObject({ kind: "error", status: 401 });
    expect(db.cancelWorldEditProposal).not.toHaveBeenCalled();
  });

  it("is a 404 for an id that isn't a proposal id", async () => {
    expect(await cancel("1001", "not-a-uuid")).toMatchObject({ kind: "error", status: 404 });
    expect(db.cancelWorldEditProposal).not.toHaveBeenCalled();
  });
});
