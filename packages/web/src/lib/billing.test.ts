import { describe, expect, it } from "vitest";
import { formatMoney, formatPrice, whyDmWaits, whyWaiting } from "./billing.ts";

describe("formatMoney", () => {
  it("shows whole Canadian dollars without cents and with the currency code", () => {
    expect(formatMoney(1000, "cad")).toBe("$10 CAD");
    expect(formatMoney(3000, "cad")).toBe("$30 CAD");
  });

  it("keeps cents when there are some", () => {
    expect(formatMoney(1250, "cad")).toBe("$12.50 CAD");
  });

  it("names another dollar so it isn't read as Canadian", () => {
    expect(formatMoney(1000, "usd")).toBe("US$10");
  });
});

describe("why recaps wait", () => {
  it.each([
    [
      "trial_used",
      "Morgan has used all their free trial sessions.",
      "You've used your 3 free sessions",
    ],
    ["subscription_ended", "Morgan's subscription has ended.", "Your subscription has ended"],
    ["credit_ended", "Morgan's credit has run out.", "Your credit has run out"],
    ["not_subscribed", "Morgan doesn't have a subscription.", "You don't have a subscription yet"],
    ["free_access_ended", "Morgan's free access has ended.", "Your free access has ended"],
    [
      "credit_revoked",
      "A site admin took back Morgan's credit.",
      "Your credit is no longer available",
    ],
    [null, null, null],
  ] as const)("is told to site admins and the DM: %s", (reason, admin, dm) => {
    const refusal = { reason, action: "subscribe" } as const;
    expect(whyDmWaits(refusal, "Morgan")).toBe(admin);
    expect(whyWaiting(refusal, 3)).toBe(dm);
  });

  it("calls a DM whose name can't be read the DM", () => {
    const refusal = { action: "subscribe" } as const;
    expect(whyDmWaits({ ...refusal, reason: "trial_used" }, null)).toBe(
      "The DM has used all their free trial sessions.",
    );
    expect(whyDmWaits({ ...refusal, reason: "credit_revoked" }, null)).toBe(
      "A site admin took back the DM's credit.",
    );
  });
});

describe("formatPrice", () => {
  it("reads the monthly plan as $10 CAD a month", () => {
    expect(
      formatPrice({ amount: 1000, currency: "cad", interval: "month", intervalCount: 1 }),
    ).toBe("$10 CAD a month");
  });

  it("reads a one-time price as the amount alone", () => {
    expect(formatPrice({ amount: 1000, currency: "cad", interval: null, intervalCount: 1 })).toBe(
      "$10 CAD",
    );
  });

  it("shows nothing without a fixed amount", () => {
    expect(formatPrice(null)).toBeNull();
    expect(
      formatPrice({ amount: null, currency: "cad", interval: "month", intervalCount: 1 }),
    ).toBeNull();
  });
});
