import {
  beginAiOutage,
  claimAiOutageProbe,
  endAiOutage,
  getAiOutage,
  type AiOutageWaitReason,
  type ResolvedAiModel,
} from "@rainbot/db";
import { probeProvider } from "./ai/discovery.ts";
import { providerBaseUrl } from "./ai/models.ts";
import { AiServiceUnavailableError } from "./errors.ts";

// Provider outages. When a request finds a provider unreachable the work
// throws AiServiceUnavailableError and is held (waiting_for is an unreachable
// reason) instead of spending its retries. The outage is one ai_outages row
// per provider, shared by every worker and every held job:
//
// - The job that notices first records it and logs it once.
// - Held jobs wake when the next probe is due. The first claims it and sends
//   one cheap request (probeProvider); the rest wait a few seconds for its
//   answer. Probes back off from 30 seconds to every 10 minutes.
// - When the provider answers, the row is deleted, the recovery is logged
//   once with how long it lasted, and every held job carries on as it wakes.
// - Work held longer than OUTAGE_MAX_HOLD_SECONDS, through an outage at least
//   that old, fails as it would have without the hold.

export const FIRST_PROBE_SECONDS = 30;
export const MAX_PROBE_SECONDS = 600;
// How long jobs that lost the claim wait for its probe to answer. Longer than
// the probe's own 10-second timeout.
export const PROBE_SETTLE_SECONDS = 15;
export const OUTAGE_MAX_HOLD_SECONDS = outageMaxHoldHours() * 60 * 60;

function outageMaxHoldHours(): number {
  const value = process.env.AI_OUTAGE_MAX_HOLD_HOURS;
  if (!value) return 7 * 24;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new Error("AI_OUTAGE_MAX_HOLD_HOURS must be a positive number");
  }
  return hours;
}

// The wait after the given number of probes: 30 s, 1, 2, 4, 8, then 10 min.
export function probeDelaySeconds(probes: number): number {
  return Math.min(FIRST_PROBE_SECONDS * 2 ** probes, MAX_PROBE_SECONDS);
}

function secondsUntil(time: Date, now: number): number {
  return Math.max(1, Math.ceil((time.getTime() - now) / 1000));
}

export function formatDuration(milliseconds: number): string {
  const minutes = Math.round(milliseconds / 60_000);
  if (minutes < 1) return `${Math.round(milliseconds / 1000)}s`;
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return [days && `${days}d`, hours && `${hours}h`, rest && `${rest}m`].filter(Boolean).join(" ");
}

function outageTarget(target: ResolvedAiModel) {
  return {
    providerId: target.provider.id,
    baseUrl: providerBaseUrl(target.provider) ?? "",
    provider: target.provider.name,
    model: target.model,
  };
}

// Builds the error for a request that found the provider unreachable.
export function unreachable(
  reason: AiOutageWaitReason,
  target: ResolvedAiModel,
  message: string,
  cause: unknown,
): AiServiceUnavailableError {
  return new AiServiceUnavailableError(reason, message, outageTarget(target), { cause });
}

// Called before work sends a request to its provider. Returns when the
// provider is not known to be down, or a probe just found it answering;
// otherwise throws AiServiceUnavailableError saying when to look again.
export async function checkAiService(
  target: ResolvedAiModel,
  reason: AiOutageWaitReason,
): Promise<void> {
  const outage = await getAiOutage(target.provider.id);
  if (!outage) return;
  const details = outageTarget(target);
  if (outage.baseUrl !== details.baseUrl) {
    // An admin moved the provider; the new address gets a real request.
    if (await endAiOutage(outage.providerId)) {
      console.log(
        `[worker] provider "${details.provider}" moved to ${details.baseUrl}; trying it again`,
      );
    }
    return;
  }
  const now = Date.now();
  const hold = (delaySeconds: number) =>
    new AiServiceUnavailableError(reason, outage.error, details, {
      delaySeconds,
      outageSince: outage.startedAt,
    });
  // Another job is probing right now: wait for its answer.
  if (
    outage.probeStartedAt &&
    now - outage.probeStartedAt.getTime() < PROBE_SETTLE_SECONDS * 1000
  ) {
    throw hold(PROBE_SETTLE_SECONDS);
  }
  if (outage.nextProbeAt.getTime() > now) throw hold(secondsUntil(outage.nextProbeAt, now));
  const next = probeDelaySeconds(outage.probes + 1);
  const claimed = await claimAiOutageProbe(
    outage.providerId,
    outage.probes,
    new Date(now),
    new Date(now + next * 1000),
  );
  if (!claimed) throw hold(PROBE_SETTLE_SECONDS);
  const probe = await probeProvider(target.provider);
  // Probe failures stay quiet: the outage was logged when it began.
  if (!probe.answered) throw hold(next);
  const startedAt = await endAiOutage(outage.providerId);
  if (startedAt) {
    console.log(
      `[worker] provider "${details.provider}" (${details.baseUrl}) answers again after ` +
        `${formatDuration(Date.now() - startedAt.getTime())}; resuming the work held for it`,
    );
  }
}

// How long held work waits before it looks again, and since when the
// provider has been down. A request that just found the provider unreachable
// records the outage, which the first job to see it logs.
export async function holdForOutage(
  failure: AiServiceUnavailableError,
): Promise<{ delaySeconds: number; outageSince: Date }> {
  if (failure.delaySeconds !== null && failure.outageSince) {
    return { delaySeconds: failure.delaySeconds, outageSince: failure.outageSince };
  }
  const now = Date.now();
  const { began, outage } = await beginAiOutage({
    providerId: failure.providerId,
    baseUrl: failure.baseUrl,
    error: failure.message,
    startedAt: new Date(now),
    nextProbeAt: new Date(now + FIRST_PROBE_SECONDS * 1000),
  });
  if (began) {
    console.warn(
      `[worker] Libby can't reach provider "${failure.provider}" (${failure.baseUrl}); ` +
        `holding the work that needs it and checking back, at most every ` +
        `${MAX_PROBE_SECONDS / 60} minutes: ${failure.message}`,
    );
  }
  return { delaySeconds: secondsUntil(outage.nextProbeAt, now), outageSince: outage.startedAt };
}

// Work gives up once it has been held, and the provider down, for longer than
// the bound, so it fails into the admin's view instead of waiting forever.
export function heldTooLong(waitingSince: Date | null, outageSince: Date): boolean {
  const limit = Date.now() - OUTAGE_MAX_HOLD_SECONDS * 1000;
  return outageSince.getTime() <= limit && waitingSince !== null && waitingSince.getTime() <= limit;
}

export function outageGaveUpMessage(failure: AiServiceUnavailableError): string {
  return `Libby couldn't reach provider "${failure.provider}" for ${formatDuration(
    OUTAGE_MAX_HOLD_SECONDS * 1000,
  )} and stopped waiting: ${failure.message}`;
}
