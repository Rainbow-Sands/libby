import { describe, expect, it } from "vitest";
import { revokeUnavailableReason } from "./admin-members.ts";

describe("revokeUnavailableReason", () => {
  const me = "admin-1";

  it("lets an admin remove another admin while others remain", () => {
    expect(revokeUnavailableReason({ id: "admin-2", isAdmin: true }, me, 2)).toBeNull();
  });

  it("explains why your own admin can't be removed", () => {
    expect(revokeUnavailableReason({ id: me, isAdmin: true }, me, 2)).toBe(
      "Libby won't remove your own admin access. Another admin can.",
    );
  });

  it("explains that the only admin stays", () => {
    expect(revokeUnavailableReason({ id: me, isAdmin: true }, me, 1)).toBe(
      "You're Libby's only admin, so your admin access stays on.",
    );
    expect(revokeUnavailableReason({ id: "admin-2", isAdmin: true }, me, 1)).toBe(
      "Libby needs at least one admin, so this one stays.",
    );
  });
});
