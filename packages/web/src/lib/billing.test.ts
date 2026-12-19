import { describe, expect, it } from "vitest";
import { formatMoney, formatPrice } from "./billing.ts";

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
