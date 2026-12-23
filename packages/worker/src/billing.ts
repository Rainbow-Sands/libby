import { claimInference, dmBillingEnabled, dmTrialSessions, type SessionAiWork } from "@rainbot/db";

// A check that takes this long counts as failed.
export const BILLING_CHECK_TIMEOUT_MS = 10_000;

// Said when the worker starts: a worker without PADDLE_PRICE_ID holds nothing
// back, which nothing else would show.
export function billingStartupLine(): string {
  if (!dmBillingEnabled()) {
    return "[billing] off (no PADDLE_PRICE_ID): every session is processed";
  }
  return `[billing] on: sessions wait until their DM's billing is active; free trial sessions: ${dmTrialSessions()}`;
}

// Whether Libby may call a model for this session now (claimInference). When
// the check itself fails or takes too long the answer is no: the work is
// parked like any other billing wait, spending no attempt, and the sweep
// checks again within a minute.
export async function inferenceAllowed(
  sessionId: string,
  options: { inTurn?: boolean; work?: SessionAiWork } = {},
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const claim = claimInference(sessionId, options);
    return await Promise.race([
      claim,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`no answer in ${BILLING_CHECK_TIMEOUT_MS / 1000} seconds`)),
          BILLING_CHECK_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    console.error(
      `[billing] could not check billing for session ${sessionId}; its AI work waits:`,
      error,
    );
    return false;
  } finally {
    clearTimeout(timer);
  }
}
