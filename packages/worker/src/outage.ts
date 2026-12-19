import {
  aiHeldJob,
  aiRequestTimeoutSeconds,
  beginAiOutage,
  claimAiOutageProbe,
  endAiOutage,
  getAiOutage,
  isAiBusyWait,
  markAiOutageAnswered,
  type AiHeldJob,
  type AiBusyWaitReason,
  type AiOutageWaitReason,
  type ResolvedAiModel,
} from "@rainbot/db";
import { probeProvider } from "./ai/discovery.ts";
import { diarizationEndpoint, providerBaseUrl, transcriptionEndpoint } from "./ai/models.ts";
import { AiServiceUnavailableError } from "./errors.ts";

// Provider outages. When a request finds a provider unreachable the work
// throws AiServiceUnavailableError and is held (waiting_for is an unreachable
// reason) instead of spending its retries. The outage is one ai_outages row
// per provider and job (transcription, recaps or diarization), shared by every worker and
// every job held for it. Each job asks a different endpoint, so an outage of
// one never holds, probes for or resumes another, and a held job's error
// names its own job's failure:
//
// - The job that notices first records it and logs it once.
// - Held jobs wake when the next probe is due. The first claims it and sends
//   one bodiless GET to the endpoint the work uses; the rest wait a few
//   seconds for its answer. Probes back off from 30 seconds to every 10
//   minutes.
// - Once a probe gets an answer, held work tries its own requests. The first
//   that gets an answer ends the outage and logs the recovery once, with how
//   long it lasted. One that finds the provider still down puts it back to
//   waiting for the next probe, keeping the outage's start and backoff, so a
//   gateway that answers probes but not requests cannot reset either.
// - Work held longer than OUTAGE_MAX_HOLD_SECONDS, through an outage at least
//   that old, fails as it would have without the hold. The same bound applies
//   to work held for a busy provider (busy.ts), counted from when it became busy.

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

// How long work waits after a request timed out on a slow provider before
// it sends it again. Short: the provider was working, only slower than the
// timeout, and the wait already lasted that long.
export const SLOW_RETRY_SECONDS = 60;
// How many times in a row work is held for a slow provider before a slow
// answer counts as an ordinary failure again: about three hours at the
// default timeout. A request that hangs the server, rather than one that is
// merely long, then spends its attempts and fails instead of being sent again
// for a week.
export const SLOW_HOLD_LIMIT = 6;
// A clip is held only three times: its timeout is minutes, not half an hour
// (transcriptionTimeoutSeconds), and a server that keeps a live session's
// clips waiting should turn them into gaps, and the run's wait into a
// finished recap, in about two hours (three holds, then twelve attempts of
// about five minutes each and their backoff) rather than nine or more.
export const TRANSCRIPTION_SLOW_HOLD_LIMIT = 3;

// Builds the error for a request the provider was too slow to answer within
// AI_REQUEST_TIMEOUT_SECONDS (undici's headers or body timeout). The work is
// held and sent again, spending no attempt, up to SLOW_HOLD_LIMIT times in a
// row (slowHold).
export function tooSlow(
  reason: AiBusyWaitReason,
  target: ResolvedAiModel,
  message: string,
  cause: unknown,
  timeoutSeconds = aiRequestTimeoutSeconds(),
): AiServiceUnavailableError {
  return new AiServiceUnavailableError(
    reason,
    `${message}: no answer within ${formatDuration(timeoutSeconds * 1000)}`,
    outageTarget(target),
    { cause, slow: true, delaySeconds: SLOW_RETRY_SECONDS },
  );
}

// The address a probe for this work asks: the same endpoint its requests
// use, so a gateway that serves other paths cannot pass for the service.
function probeUrl(target: ResolvedAiModel, reason: AiOutageWaitReason): string | null {
  if (reason === "transcription_unreachable") return transcriptionEndpoint(target.provider);
  if (reason === "diarization_unreachable") return diarizationEndpoint(target.provider);
  const baseUrl = providerBaseUrl(target.provider);
  if (!baseUrl) return null;
  return `${baseUrl}/${target.provider.kind === "anthropic" ? "messages" : "chat/completions"}`;
}

// Called before work sends a request to its provider. Returns when the
// provider is not known to be down, or a probe has found it answering;
// otherwise throws AiServiceUnavailableError saying when to look again.
// Returns true when the provider is coming back from an outage, so the caller
// reports the answer it gets (aiServiceAnswered).
export async function checkAiService(
  target: ResolvedAiModel,
  reason: AiOutageWaitReason,
): Promise<boolean> {
  const job = aiHeldJob(reason);
  const outage = await getAiOutage(target.provider.id, job);
  if (!outage) return false;
  const details = outageTarget(target);
  if (outage.baseUrl !== details.baseUrl) {
    // An admin moved the provider; the new address gets a real request.
    if (await endAiOutage(outage.providerId, job)) {
      console.log(
        `[worker] ${job} provider "${details.provider}" moved to ${details.baseUrl}; trying it again`,
      );
    }
    return false;
  }
  if (outage.answeredAt) return true;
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
    job,
    outage.probes,
    new Date(now),
    new Date(now + next * 1000),
  );
  if (!claimed) throw hold(PROBE_SETTLE_SECONDS);
  const url = probeUrl(target, reason);
  const probe = url ? await probeProvider(target.provider, url) : { answered: true };
  // Probe failures stay quiet: the outage was logged when it began.
  if (!probe.answered) throw hold(next);
  await markAiOutageAnswered(outage.providerId, job, new Date());
  return true;
}

// A request for `job` to a provider coming back from an outage got an answer:
// that job's outage is over. Logged once, by whichever job ends it.
export async function aiServiceAnswered(target: ResolvedAiModel, job: AiHeldJob): Promise<void> {
  const startedAt = await endAiOutage(target.provider.id, job);
  if (startedAt) {
    const { provider, baseUrl } = outageTarget(target);
    console.log(
      `[worker] ${job} provider "${provider}" (${baseUrl}) answers again after ` +
        `${formatDuration(Date.now() - startedAt.getTime())}; resuming the work held for it`,
    );
  }
}

// Whether work that failed may be held for a slow provider again: the
// failure to handle and, when it is held, the slowHolds its next job carries.
// Past SLOW_HOLD_LIMIT holds in a row, the slow answer becomes an ordinary
// error that spends an attempt. Any other failure is returned as it is, and
// its next job carries no count, so the count is of holds in a row.
export function slowHold(
  failure: Error,
  held = 0,
  limit = SLOW_HOLD_LIMIT,
): { failure: Error; slowHolds: number | undefined } {
  if (!(failure instanceof AiServiceUnavailableError) || !failure.slow) {
    return { failure, slowHolds: undefined };
  }
  if (held >= limit) {
    return {
      failure: new Error(`${failure.message} (${held + 1} times in a row)`, { cause: failure }),
      slowHolds: held,
    };
  }
  return { failure, slowHolds: held + 1 };
}

// The slow holds in a row a job's delivery starts from. Every slow hold
// sends a new job carrying the count, so on the job's first delivery
// (retryCount 0) its count stands. A retry means the previous delivery threw
// back to pg-boss: an ordinary failure, which drops the count, so the
// provider's next slow answer is held again; or a slow answer past the limit,
// which spent an attempt and must keep spending them. A count below the
// limit can only be the first, so it drops; one at the limit is kept (after an
// ordinary failure too, so such a job's next slow answer spends an attempt
// rather than being held again).
export function slowHoldsInARow(
  held: number | undefined,
  retryCount: number,
  limit = SLOW_HOLD_LIMIT,
): number {
  if (!held) return 0;
  if (retryCount === 0 || held >= limit) return held;
  return 0;
}

// How long held work waits before it looks again, and since when the
// provider has been down. A request that just found the provider unreachable
// records the outage, which the first job to see it logs. A slow provider has
// no outage: slowHold bounds its holds, so it reports one starting now, which
// heldTooLong never gives up on.
export async function holdForOutage(
  failure: AiServiceUnavailableError,
): Promise<{ delaySeconds: number; outageSince: Date }> {
  if (failure.slow) {
    console.warn(
      `[worker] provider "${failure.provider}" (${failure.baseUrl}) is slow to answer for ` +
        `model "${failure.model}"; trying again in ${SLOW_RETRY_SECONDS}s without spending an attempt ` +
        `(if it needs longer, raise its timeout; see ai-timeouts.ts): ${failure.message}`,
    );
    return { delaySeconds: failure.delaySeconds ?? SLOW_RETRY_SECONDS, outageSince: new Date() };
  }
  if (failure.delaySeconds !== null && failure.outageSince) {
    return { delaySeconds: failure.delaySeconds, outageSince: failure.outageSince };
  }
  const now = Date.now();
  const { began, outage } = await beginAiOutage({
    providerId: failure.providerId,
    job: failure.job,
    baseUrl: failure.baseUrl,
    error: failure.message,
    startedAt: new Date(now),
    nextProbeAt: new Date(now + FIRST_PROBE_SECONDS * 1000),
  });
  if (began) {
    console.warn(
      `[worker] Libby can't reach ${failure.job} provider "${failure.provider}" (${failure.baseUrl}); ` +
        `holding the ${failure.job} work that needs it and checking back, at most every ` +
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
  const bound = formatDuration(OUTAGE_MAX_HOLD_SECONDS * 1000);
  return isAiBusyWait(failure.reason)
    ? `Libby's provider "${failure.provider}" was too busy to take this for ${bound}, so she stopped waiting: ${failure.message}`
    : `Libby couldn't reach provider "${failure.provider}" for ${bound} and stopped waiting: ${failure.message}`;
}
