import {
  aiHeldJob,
  isAiBusyWait,
  isAiOutageWait,
  type AiAssignment,
  type AiBusySummary,
  type AiHeldJob,
  type AiOutageSummary,
  type AiSettingsWait,
} from "@rainbot/db";

// The work an outage holds. Ask Libby is not held: it answers that it can't
// reach the provider.
export type HeldJob = AiHeldJob;

export type NextCheck =
  // A probe found the provider answering; held work is sending its own
  // requests, and the first answer ends the outage.
  | { kind: "answered" }
  // Probes run only when held work wakes, so with nothing held the next
  // check is the next request that needs the provider.
  | { kind: "on-demand" }
  // Held work wakes and probes at this time (or a probe is due or running).
  | { kind: "at"; at: Date };

export interface AiOutageView {
  providerId: string;
  // The job whose requests can't reach the provider. Each job has its own
  // outage, since each job asks a different endpoint.
  job: HeldJob;
  providerName: string;
  baseUrl: string;
  error: string;
  startedAt: Date;
  probes: number;
  nextCheck: NextCheck;
  // The outage's job, with how many sessions it holds, when that job goes to
  // this provider or has sessions held for it; empty otherwise.
  held: { job: HeldJob; sessions: number }[];
}

// Busy and slow work wait under the same reasons, so the cause tells them
// apart: a slow hold is never counted under a busy provider.
function heldJob(wait: AiSettingsWait, cause: "outage" | "busy" | "slow"): HeldJob | null {
  if (wait.cause !== cause) return null;
  if (cause === "outage") return isAiOutageWait(wait.reason) ? aiHeldJob(wait.reason) : null;
  return isAiBusyWait(wait.reason) ? aiHeldJob(wait.reason) : null;
}

// Which provider a campaign's job goes to: its override, else the default.
function providerFor(
  assignments: AiAssignment[],
  campaignId: string,
  job: HeldJob,
): string | undefined {
  const override = assignments.find((a) => a.campaignId === campaignId && a.job === job);
  return (override ?? assignments.find((a) => a.campaignId === null && a.job === job))?.providerId;
}

// The sessions held for one cause, per provider and job: each counted under
// the provider its job goes to now, the one its next attempt will try. Gives
// the held entry for a provider's job: with its count when that job goes to
// the provider or has sessions held for it, empty otherwise.
function heldPerProviderJob(
  assignments: AiAssignment[],
  waits: AiSettingsWait[],
  cause: "outage" | "busy" | "slow",
): (providerId: string, job: HeldJob) => { job: HeldJob; sessions: number }[] {
  const counts = new Map<string, number>();
  for (const wait of waits) {
    const job = heldJob(wait, cause);
    if (!job) continue;
    const providerId = providerFor(assignments, wait.campaignId, job);
    if (!providerId) continue;
    const key = `${providerId}:${job}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return (providerId, job) => {
    const sessions = counts.get(`${providerId}:${job}`) ?? 0;
    const assigned = assignments.some((a) => a.providerId === providerId && a.job === job);
    return sessions || assigned ? [{ job, sessions }] : [];
  };
}

// Puts each held session under the outage of the provider its job goes to
// now, the one its next attempt will try.
export function describeAiOutages(
  outages: AiOutageSummary[],
  assignments: AiAssignment[],
  waits: AiSettingsWait[],
): AiOutageView[] {
  const heldFor = heldPerProviderJob(assignments, waits, "outage");
  return outages.map((outage) => {
    const { job } = outage;
    const held = heldFor(outage.providerId, job);
    const holding = held.some((entry) => entry.sessions > 0);
    const nextCheck: NextCheck = outage.answeredAt
      ? { kind: "answered" }
      : holding
        ? { kind: "at", at: outage.nextProbeAt }
        : { kind: "on-demand" };
    return {
      providerId: outage.providerId,
      job,
      providerName: outage.providerName,
      baseUrl: outage.baseUrl,
      error: outage.error,
      startedAt: outage.startedAt,
      probes: outage.probes,
      nextCheck,
      held,
    };
  });
}

// A provider answering one job's requests with 429 Too Many Requests that is
// holding that job's work: up, but with no room (worker busy.ts). It lets one
// request through when its hold runs out (`busyUntil`), and any answer but
// another 429 ends it.
export interface AiBusyView {
  providerId: string;
  job: HeldJob;
  providerName: string;
  baseUrl: string;
  error: string;
  since: Date;
  // When the next request is let through, while that is still ahead.
  nextRequestAt: Date | null;
  held: { job: HeldJob; sessions: number }[];
}

// Busy providers holding work now (listAiBusy's `holding`: past a single
// strike, not stale, and with held work left), one per provider and job,
// each with the sessions it holds, as describeAiOutages does.
export function describeAiBusy(
  busy: AiBusySummary[],
  assignments: AiAssignment[],
  waits: AiSettingsWait[],
  now: Date,
): AiBusyView[] {
  const heldFor = heldPerProviderJob(assignments, waits, "busy");
  return busy
    .filter((provider) => provider.holding)
    .map((provider) => ({
      providerId: provider.providerId,
      job: provider.job,
      providerName: provider.providerName,
      baseUrl: provider.baseUrl,
      error: provider.error,
      since: provider.heldSince!,
      nextRequestAt:
        provider.busyUntil && provider.busyUntil.getTime() > now.getTime()
          ? provider.busyUntil
          : null,
      held: heldFor(provider.providerId, provider.job),
    }));
}

// A provider too slow to answer one job's requests within their timeout,
// holding that job's work: each request that times out is sent again a
// minute later without spending an attempt, a few times in a row (worker
// outage.ts, slowHold). Nothing records the provider itself, so it is put
// together from the held sessions, each under the provider its job goes to
// now, as the outage and busy counts do. The provider is null when the job
// has none assigned any more.
export interface AiSlowView {
  providerId: string | null;
  providerName: string | null;
  job: HeldJob;
  // When the first session it holds began waiting for its current reason
  // (waiting_reason_since, through listAiSettingsWaits), not when its hold
  // began: waiting_since stays put across reasons for the give-up clock.
  since: Date;
  // The next time held work is sent again; null while it is all being sent.
  resendAt: Date | null;
  sessions: number;
  // The newest held session's error: which provider and model, and the
  // timeout it missed.
  error: string | null;
}

export function describeAiSlow(
  assignments: AiAssignment[],
  waits: AiSettingsWait[],
  now: Date,
): AiSlowView[] {
  const views = new Map<string, AiSlowView & { newest: number }>();
  for (const wait of waits) {
    const job = heldJob(wait, "slow");
    if (!job) continue;
    const providerId = providerFor(assignments, wait.campaignId, job) ?? null;
    const key = `${providerId}:${job}`;
    const since = wait.since ?? now;
    const resendAt = wait.resendAt ?? null;
    const current = views.get(key);
    if (!current) {
      views.set(key, {
        providerId,
        providerName: assignments.find((a) => a.providerId === providerId)?.providerName ?? null,
        job,
        since,
        resendAt,
        sessions: 1,
        error: wait.detail,
        newest: since.getTime(),
      });
      continue;
    }
    current.sessions += 1;
    if (since < current.since) current.since = since;
    if (resendAt && (!current.resendAt || resendAt < current.resendAt)) {
      current.resendAt = resendAt;
    }
    if (since.getTime() >= current.newest) {
      current.newest = since.getTime();
      current.error = wait.detail;
    }
  }
  return [...views.values()]
    .map(({ newest: _newest, ...view }) => view)
    .toSorted((a, b) => a.since.getTime() - b.since.getTime());
}
