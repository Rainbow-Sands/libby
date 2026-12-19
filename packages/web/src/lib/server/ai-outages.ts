import {
  aiHeldJob,
  isAiOutageWait,
  type AiAssignment,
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

function heldJob(wait: AiSettingsWait): HeldJob | null {
  return isAiOutageWait(wait.reason) ? aiHeldJob(wait.reason) : null;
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

// Puts each held session under the outage of the provider its job goes to
// now, the one its next attempt will try.
export function describeAiOutages(
  outages: AiOutageSummary[],
  assignments: AiAssignment[],
  waits: AiSettingsWait[],
): AiOutageView[] {
  const counts = new Map<string, number>();
  for (const wait of waits) {
    const job = heldJob(wait);
    if (!job) continue;
    const providerId = providerFor(assignments, wait.campaignId, job);
    if (!providerId) continue;
    const key = `${providerId}:${job}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return outages.map((outage) => {
    const { job } = outage;
    const sessions = counts.get(`${outage.providerId}:${job}`) ?? 0;
    const assigned = assignments.some((a) => a.providerId === outage.providerId && a.job === job);
    const held = sessions || assigned ? [{ job, sessions }] : [];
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
