import { BILLING_CONFIG } from "$lib/server/env";
import { PaddleBilling } from "./paddle.ts";
import type { BillingProvider } from "./provider.ts";

// The configured billing provider, or null when billing is off (no PADDLE_*
// variables).
export const billing: BillingProvider | null = BILLING_CONFIG
  ? new PaddleBilling(BILLING_CONFIG)
  : null;

export type { BillingPrice, BillingProvider, ClientCheckout } from "./provider.ts";
