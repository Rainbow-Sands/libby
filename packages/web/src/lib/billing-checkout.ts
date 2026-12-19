// The browser half of checkout: loads Paddle.js and opens its overlay with
// what the server built (`ClientCheckout`). Paddle shows the tax and takes the
// payment; when it's done, Libby's own return page takes over, so the
// overlay never needs a success URL. The script comes from cdn.paddle.com and
// the overlay from (sandbox-)buy.paddle.com, which kit.csp allows.
import type { ClientCheckout } from "$lib/server/billing/provider";

const PADDLE_JS = "https://cdn.paddle.com/paddle/v2/paddle.js";

interface PaddleEvent {
  name?: string;
  data?: { transaction_id?: string };
}

interface PaddleGlobal {
  Environment: { set(environment: string): void };
  Initialize(options: { token: string; eventCallback: (event: PaddleEvent) => void }): void;
  Checkout: {
    open(options: {
      items: { priceId: string; quantity: number }[];
      customer?: { id: string };
      customData: Record<string, string>;
      settings: {
        displayMode: "overlay";
        allowLogout: boolean;
        theme: "light" | "dark";
        variant: "one-page";
      };
    }): void;
  };
}

declare global {
  interface Window {
    Paddle?: PaddleGlobal;
  }
}

let loading: Promise<PaddleGlobal> | null = null;
let initializedWith: string | null = null;
let onCompleted: ((transactionId: string) => void) | null = null;

function loadPaddle(): Promise<PaddleGlobal> {
  loading ??= new Promise((resolve, reject) => {
    if (window.Paddle) return resolve(window.Paddle);
    const script = document.createElement("script");
    script.src = PADDLE_JS;
    script.async = true;
    script.addEventListener("load", () =>
      window.Paddle ? resolve(window.Paddle) : reject(new Error("Paddle.js didn't load")),
    );
    script.addEventListener("error", () => {
      loading = null;
      reject(new Error("Paddle.js didn't load"));
    });
    document.head.append(script);
  });
  return loading;
}

// Opens the overlay. `completed` runs with the transaction id once the
// payment has gone through.
export async function openCheckout(
  checkout: ClientCheckout,
  completed: (transactionId: string) => void,
): Promise<void> {
  const paddle = await loadPaddle();
  if (initializedWith !== checkout.token) {
    if (checkout.environment === "sandbox") paddle.Environment.set("sandbox");
    paddle.Initialize({
      token: checkout.token,
      eventCallback: (event) => {
        if (event.name === "checkout.completed" && event.data?.transaction_id) {
          onCompleted?.(event.data.transaction_id);
        }
      },
    });
    initializedWith = checkout.token;
  }
  onCompleted = completed;
  paddle.Checkout.open({
    items: checkout.items,
    ...(checkout.customerId ? { customer: { id: checkout.customerId } } : {}),
    customData: checkout.customData,
    settings: {
      displayMode: "overlay",
      // A returning customer stays the customer Libby knows.
      allowLogout: !checkout.customerId,
      theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      variant: "one-page",
    },
  });
}
