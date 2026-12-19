import type { SubscriptionSnapshot } from "@rainbot/db";

// The billing provider behind Libby's DM subscriptions and sponsorships.
// Paddle is the one implementation (`paddle.ts`); tests use a fake. Nothing
// outside `$lib/server/billing` talks to the provider directly, except the
// browser half of checkout (`$lib/billing-checkout`), which opens the overlay
// this interface describes.

// A price as the provider holds it, for display only: amounts are never
// computed from it.
export interface BillingPrice {
  // In the currency's minor unit (cents), or null for a price without a fixed amount.
  amount: number | null;
  currency: string;
  // "month", "year", ... for a recurring price; null for a one-time price.
  interval: string | null;
  intervalCount: number;
}

// What a sponsorship checkout is for, carried on the checkout itself so the
// webhook and the return page credit the same DM.
export interface Sponsorship {
  dmUserId: string;
  sponsorUserId: string;
  campaignId: string;
  months: number;
}

// Everything the browser needs to open the provider's checkout overlay on
// Libby's own page. Nothing in it is secret: the token is a client-side token
// and the custom data is signed, so the webhook can tell it wasn't altered.
export interface ClientCheckout {
  provider: "paddle";
  environment: "sandbox" | "production";
  token: string;
  items: { priceId: string; quantity: number }[];
  // The payer's existing customer, so a returning DM isn't asked to make a
  // second one; null lets checkout create one from the email they give.
  customerId: string | null;
  customData: Record<string, string>;
}

export interface CheckoutSummary {
  id: string;
  customerId: string | null;
  // Whose checkout this is and what for, from the signed custom data; null
  // when it carries none Libby signed.
  userId: string | null;
  kind: "subscription" | "sponsorship" | null;
  subscriptionId: string | null;
  // A sponsorship that has been paid for; null for subscriptions and for
  // payments that haven't gone through yet. `months` is what was paid for.
  paidSponsorship: Sponsorship | null;
}

// Webhook events, reduced to what Libby does about them.
export type BillingEvent =
  | {
      id: string;
      type: string;
      kind: "subscription";
      customerId: string;
      // The Libby user the subscription was bought for, from signed custom
      // data, so the first event can link the customer to them.
      userId: string | null;
      // A subscription that has just been created.
      created: boolean;
    }
  | {
      id: string;
      type: string;
      kind: "sponsorship";
      customerId: string | null;
      checkoutId: string;
      sponsorship: Sponsorship;
    }
  | { id: string; type: string; kind: "ignored"; customerId: string | null };

export class WebhookSignatureError extends Error {}

export interface BillingProvider {
  readonly name: string;
  // Whether players can sponsor their DM (a sponsorship price is configured).
  readonly sponsorshipsEnabled: boolean;
  getPrices(): Promise<{ subscription: BillingPrice; sponsorMonth: BillingPrice | null }>;
  createSubscriptionCheckout(input: { userId: string; customerId: string | null }): ClientCheckout;
  createSponsorshipCheckout(input: {
    customerId: string | null;
    sponsorship: Sponsorship;
  }): ClientCheckout;
  // A short-lived link to the provider's customer portal.
  createPortal(input: { customerId: string; subscriptionId: string | null }): Promise<string>;
  getCheckout(checkoutId: string): Promise<CheckoutSummary>;
  // The customer's current subscription, or status "none".
  getSubscription(customerId: string): Promise<SubscriptionSnapshot>;
  // Moves a subscription's next charge to `until` without charging for the
  // gap (credit covers it).
  deferBilling(subscriptionId: string, until: Date): Promise<void>;
  // Verifies the signature and parses the event; throws WebhookSignatureError.
  parseWebhook(rawBody: string, headers: Headers): BillingEvent;
}
