import { afterEach, describe, expect, it, vi } from "vitest";
import { billingStartupLine } from "./billing.ts";

afterEach(() => vi.unstubAllEnvs());

describe("billingStartupLine", () => {
  it("says a worker without PADDLE_PRICE_ID processes everything", () => {
    vi.stubEnv("PADDLE_PRICE_ID", "");
    expect(billingStartupLine()).toMatch(/off \(no PADDLE_PRICE_ID\): every session is processed/);
  });

  it("says billing is on, with the trial limit", () => {
    vi.stubEnv("PADDLE_PRICE_ID", "pri_1");
    vi.stubEnv("DM_TRIAL_SESSIONS", "3");
    expect(billingStartupLine()).toMatch(/on: .* free trial sessions: 3$/);
  });
});
