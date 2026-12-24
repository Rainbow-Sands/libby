import {
  aiHeldJob,
  getAiBusy,
  updateAiBusy,
  type AiBusy,
  type AiBusyWaitReason,
  type AiHeldJob,
  type AiOutageWaitReason,
  type ResolvedAiModel,
} from "@rainbot/db";
import { providerBaseUrl } from "./ai/models.ts";
import { onceDatabaseAnswers } from "./database-outage.ts";
import { AiServiceUnavailableError } from "./errors.ts";
import { formatDuration } from "./outage.ts";

// Busy providers. A provider that answers 429 Too Many Requests is up but has
// no room, like a local llama-swap at its concurrency limit. Busy clears in
// seconds or minutes, so held work spends no attempts, but unlike an outage
// the requests themselves are the probe: there is nothing cheaper to ask.
// Like an outage, a busy period is kept per provider and job: a server may
// limit transcription and chat completions separately, so 429s to one job's
// requests never hold the other's, and its answers never end the other's.
//
// - One 429 is a strike, and an ordinary retry: the job spends one attempt on
//   the queue's backoff. A lone 429 says little (one request too many at one
//   moment), it clears before the retry, and it costs at most one attempt per
//   busy period across all the work, since the next 429 makes the provider
//   busy.
// - A second 429 with no answer in between (within BUSY_STRIKE_WINDOW), or
//   any 429 with Retry-After, makes the provider busy: work that needs it is
//   held (waiting_for transcription_busy or recaps_busy) until Retry-After
//   says, or for a backoff from 15 seconds to 3 minutes. Logged once.
// - When the hold runs out, one request is let through, like an outage's
//   probe, and nothing else goes until it is answered (or RELEASE_ANSWER
//   seconds pass, in case its job died). A 429 extends the hold; any other
//   answer ends the busy period. Every held job was given its own turn to
//   wake, BUSY_RELEASE_SPACING_SECONDS apart, so once the provider has room
//   the held work comes back staggered rather than all at once.
// - Any answer but a 429 ends the busy period, logged once with how long it
//   lasted, if its request was sent after the provider became busy (only
//   released requests go then); for a lone strike, after that 429. Answers to
//   older requests do not: a concurrency-limited server finishes old requests
//   while it refuses new ones. Nor does a late 429 to an old request extend
//   the hold.
// - Work held longer than AI_OUTAGE_MAX_HOLD_HOURS, while the provider has
//   been busy at least that long, fails as it would have without the hold
//   (outage.ts's heldTooLong).
// - A 429 that says the account's quota is spent (OpenAI's insufficient_quota)
//   is not busy: waiting does not refill it, so it stays an ordinary retry.

// Two 429s further apart than this, with nothing in between, are two one-off
// strikes rather than a busy provider.
export const BUSY_STRIKE_WINDOW_SECONDS = 600;
export const FIRST_BUSY_HOLD_SECONDS = 15;
// Shorter than an outage's 10 minutes between probes: busy clears fast.
export const MAX_BUSY_HOLD_SECONDS = 180;
// Retry-After longer than this is looked at again after this long.
export const MAX_RETRY_AFTER_SECONDS = 60 * 60;
// How far apart held jobs are given turns to wake. Longer than pg-boss's
// two-second polling, so jobs keep the order they were given.
export const BUSY_RELEASE_SPACING_SECONDS = 5;
// How long the one request let through after a hold has to be answered
// before another goes: long enough for a slow recap call on a local GPU to
// finish, short enough that a job that died with it does not stall the rest.
export const RELEASE_ANSWER_SECONDS = 120;

const BUSY_REASONS: Record<AiOutageWaitReason, AiBusyWaitReason> = {
  transcription_unreachable: "transcription_busy",
  recaps_unreachable: "recaps_busy",
  diarization_unreachable: "diarization_busy",
};

export function busyReason(reason: AiOutageWaitReason): AiBusyWaitReason {
  return BUSY_REASONS[reason];
}

// The hold after the given number of holds: 15 s, 30 s, 1, 2, then 3 min.
export function busyHoldSeconds(holds: number): number {
  return Math.min(FIRST_BUSY_HOLD_SECONDS * 2 ** Math.max(0, holds - 1), MAX_BUSY_HOLD_SECONDS);
}

// Retry-After in seconds, from either form the header takes: a number of
// seconds or an HTTP date. Null when absent or unreadable. A date in the past
// or 0 is still a Retry-After: one second.
export function parseRetryAfter(value: string | null | undefined, now: number): number | null {
  const text = value?.trim();
  if (!text) return null;
  let seconds: number;
  if (/^\d+$/.test(text)) {
    seconds = Number(text);
  } else {
    // An HTTP date names its day and month; anything else is unreadable.
    if (!/[a-z]/i.test(text)) return null;
    const at = Date.parse(text);
    if (Number.isNaN(at)) return null;
    seconds = Math.ceil((at - now) / 1000);
  }
  return Math.min(Math.max(1, seconds), MAX_RETRY_AFTER_SECONDS);
}

// A 429 that means the account is out of quota or credit, not that the
// provider is busy.
export function quotaExhausted(body: string | null | undefined): boolean {
  if (!body) return false;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown; type?: unknown } };
    return (
      parsed?.error?.code === "insufficient_quota" || parsed?.error?.type === "insufficient_quota"
    );
  } catch {
    return false;
  }
}

function addSeconds(time: number, seconds: number): Date {
  return new Date(time + seconds * 1000);
}

function later(a: Date | null, b: Date | null): Date | null {
  if (!a) return b;
  if (!b) return a;
  return a.getTime() >= b.getTime() ? a : b;
}

// A busy row nothing has touched for the strike window, with its hold and
// every turn it gave out long past: its work finished or gave up before a
// request could end it. It no longer says anything about the provider.
export function staleBusy(busy: AiBusy, now: number): boolean {
  const last = Math.max(
    busy.lastRejectedAt.getTime(),
    busy.busyUntil?.getTime() ?? 0,
    busy.queuedUntil?.getTime() ?? 0,
  );
  return now - last > BUSY_STRIKE_WINDOW_SECONDS * 1000;
}

// What a 429 does to a provider's busy row. `held` is whether the provider is
// now busy; `began` is true for the one 429 that made it so.
export function busyAfterRejection(
  current: AiBusy | null,
  rejection: {
    providerId: string;
    job: AiHeldJob;
    baseUrl: string;
    error: string;
    now: number;
    retryAfterSeconds: number | null;
    // When the refused request was sent; now when not given.
    sentAt?: number;
  },
): { next: AiBusy; held: boolean; began: boolean } {
  const { now, retryAfterSeconds } = rejection;
  // A strike or busy period too old to count, or one recorded for an
  // address the admin has since changed, starts over.
  const base =
    current && current.baseUrl === rejection.baseUrl && !staleBusy(current, now) ? current : null;
  const strikes = (base?.strikes ?? 0) + 1;
  const held = Boolean(base?.heldSince) || strikes >= 2 || retryAfterSeconds !== null;
  const common = {
    providerId: rejection.providerId,
    job: rejection.job,
    baseUrl: rejection.baseUrl,
    error: rejection.error,
    strikes,
    lastRejectedAt: new Date(now),
  };
  if (!held) {
    const next = {
      ...common,
      holds: 0,
      heldSince: null,
      busyUntil: null,
      releaseAt: null,
      queuedUntil: null,
    };
    return { next, held: false, began: false };
  }
  // A 429 to a request let through after the hold ran out extends it, with a
  // longer backoff. 429s to requests sent before then do not, even when they
  // arrive late: they say nothing about the provider since.
  const sentAt = rejection.sentAt ?? now;
  const expired = !base?.busyUntil || base.busyUntil.getTime() <= Math.min(sentAt, now);
  const holds = (base?.holds ?? 0) + (expired ? 1 : 0);
  // Only a Retry-After lengthens a hold that is still on.
  const busyUntil = expired
    ? addSeconds(now, retryAfterSeconds ?? busyHoldSeconds(holds))
    : later(
        base!.busyUntil,
        retryAfterSeconds === null ? null : addSeconds(now, retryAfterSeconds),
      )!;
  const next: AiBusy = {
    ...common,
    holds,
    heldSince: base?.heldSince ?? new Date(now),
    busyUntil,
    // Nothing goes before the hold runs out. Turns already given out stand,
    // and new ones follow them, so no two jobs are ever given the same turn;
    // a job whose turn comes while the hold is on takes the next free one.
    releaseAt: expired ? busyUntil : later(base?.releaseAt ?? null, busyUntil),
    queuedUntil: later(base?.queuedUntil ?? null, busyUntil),
  };
  return { next, held: true, began: !base?.heldSince };
}

export type Release =
  | { pass: true }
  // Wait this long, for the job's turn.
  | { pass: false; delaySeconds: number; heldSince: Date };

// Whether the next request to this provider would be let through now.
export function wouldRelease(current: AiBusy, now: number): boolean {
  if (!current.heldSince) return true;
  const busyUntil = current.busyUntil?.getTime() ?? now;
  const releaseAt = current.releaseAt?.getTime() ?? busyUntil;
  return now >= busyUntil && now >= releaseAt;
}

// Whether a request may go to a busy provider now, and the row after it.
// Once the hold has run out, one request goes and releaseAt moves
// RELEASE_ANSWER_SECONDS on, until its answer ends the busy period (the row
// is deleted) or extends the hold (releaseAt goes back to busyUntil). Every
// other job gets the next free turn at the end of the queue (queuedUntil) and
// wakes then. Turns only move forward, so no two jobs share one.
export function releaseFor(current: AiBusy, now: number): { next: AiBusy; release: Release } {
  if (!current.heldSince) return { next: current, release: { pass: true } };
  const spacing = BUSY_RELEASE_SPACING_SECONDS * 1000;
  const busyUntil = current.busyUntil?.getTime() ?? now;
  if (wouldRelease(current, now)) {
    return {
      next: { ...current, releaseAt: new Date(now + RELEASE_ANSWER_SECONDS * 1000) },
      release: { pass: true },
    };
  }
  // Not after releaseAt: that is only how long the released request has to
  // answer, and it usually answers much sooner. At least the spacing out,
  // so jobs waiting on an open release wake one per turn, not every second.
  const turn = Math.max(current.queuedUntil?.getTime() ?? 0, busyUntil, now + spacing);
  return {
    next: { ...current, queuedUntil: new Date(turn + spacing) },
    release: {
      pass: false,
      delaySeconds: Math.max(1, Math.ceil((turn - now) / 1000)),
      heldSince: current.heldSince,
    },
  };
}

// A request sent at `sentAt` got an answer other than 429. It clears a strike
// only if it was sent after the last 429. It ends a busy period if it was
// sent after the period began: requests then go out only when let through,
// and a slow one that answers after a later release was refused still shows
// the provider taking work.
export function busyAfterAnswer(
  current: AiBusy | null,
  sentAt: number,
): { next: AiBusy | null; ended: AiBusy | null } {
  if (!current) return { next: null, ended: null };
  const since = current.heldSince ?? current.lastRejectedAt;
  if (since.getTime() > sentAt) return { next: current, ended: null };
  return { next: null, ended: current };
}

function busyTarget(target: ResolvedAiModel) {
  return {
    providerId: target.provider.id,
    baseUrl: providerBaseUrl(target.provider) ?? "",
    provider: target.provider.name,
    model: target.model,
  };
}

function hold(
  reason: AiOutageWaitReason,
  target: ResolvedAiModel,
  message: string,
  release: Extract<Release, { pass: false }>,
  cause?: unknown,
): AiServiceUnavailableError {
  return new AiServiceUnavailableError(busyReason(reason), message, busyTarget(target), {
    cause,
    delaySeconds: release.delaySeconds,
    outageSince: release.heldSince,
  });
}

// Called before work sends a request, after the outage check. Returns whether
// the provider has a busy row (a strike, or a hold this request was let
// through), so an answer to the request can clear it (aiServiceAnswered);
// throws a hold when the request must wait its turn. With `onlyIfHeld`, it
// only throws a hold when the request would be held, and leaves the release
// for a later checkBusy right before the request, as a clip does before it
// downloads its audio.
export async function checkBusy(
  target: ResolvedAiModel,
  reason: AiOutageWaitReason,
  options: { onlyIfHeld?: boolean } = {},
): Promise<boolean> {
  const job = aiHeldJob(reason);
  const busy = await getAiBusy(target.provider.id, job);
  if (!busy) return false;
  const details = busyTarget(target);
  // An admin moved the provider, whose new address gets a real request, or
  // the row is stale: drop it.
  const gone = (current: AiBusy) =>
    current.baseUrl !== details.baseUrl || staleBusy(current, Date.now());
  if (gone(busy)) {
    const ended = await updateAiBusy(details.providerId, job, (current) =>
      current && gone(current) ? { next: null, result: current } : { next: current, result: null },
    );
    if (ended?.heldSince && ended.baseUrl === details.baseUrl) {
      console.log(
        `[worker] ${job} provider "${details.provider}" (${details.baseUrl}) has sent no 429 since ` +
          `${ended.lastRejectedAt.toISOString()}; ending its busy period after ` +
          `${formatDuration(ended.lastRejectedAt.getTime() - ended.heldSince.getTime())}`,
      );
    }
    return false;
  }
  if (!busy.heldSince) return true;
  if (options.onlyIfHeld && wouldRelease(busy, Date.now())) return true;
  const release = await updateAiBusy(details.providerId, job, (current) => {
    if (!current?.heldSince) return { next: current, result: { pass: true } as Release };
    const turn = releaseFor(current, Date.now());
    return { next: turn.next, result: turn.release };
  });
  if (!release.pass) throw hold(reason, target, busy.error, release);
  return true;
}

// A request got 429 Too Many Requests. Returns the hold to throw when the
// provider is now busy (and logs it once, when it becomes busy), or null when
// this is a strike that stays an ordinary retry.
export async function providerRejected(
  target: ResolvedAiModel,
  reason: AiOutageWaitReason,
  message: string,
  response: {
    retryAfter: string | null | undefined;
    body: string | null | undefined;
    sentAt?: Date;
  },
  cause?: unknown,
): Promise<AiServiceUnavailableError | null> {
  if (quotaExhausted(response.body)) return null;
  const details = busyTarget(target);
  const job = aiHeldJob(reason);
  const retryAfterSeconds = parseRetryAfter(response.retryAfter, Date.now());
  const { began, release } = await updateAiBusy<{ began: boolean; release: Release | null }>(
    details.providerId,
    job,
    (current) => {
      const now = Date.now();
      const rejected = busyAfterRejection(current, {
        providerId: details.providerId,
        job,
        baseUrl: details.baseUrl,
        error: message,
        now,
        retryAfterSeconds,
        sentAt: response.sentAt?.getTime(),
      });
      if (!rejected.held) return { next: rejected.next, result: { began: false, release: null } };
      const turn = releaseFor(rejected.next, now);
      return { next: turn.next, result: { began: rejected.began, release: turn.release } };
    },
  );
  if (!release || release.pass) return null;
  if (began) {
    console.warn(
      `[worker] ${job} provider "${details.provider}" (${details.baseUrl}) is busy; holding ` +
        `the ${job} work that needs it, ${retryAfterSeconds !== null ? `for ${retryAfterSeconds}s as it asked` : "backing off"}, ` +
        `and letting it back in one request at a time: ${message}`,
    );
  }
  return hold(reason, target, message, release, cause);
}

// A request for `job` sent at `sentAt`, when the provider had a busy row for
// it, got an answer other than 429: that busy period is over. Logged once, by
// the job that ends it.
export async function busyAnswered(
  target: ResolvedAiModel,
  job: AiHeldJob,
  sentAt: Date,
): Promise<void> {
  // Like aiServiceAnswered, it must not lose the answer.
  const ended = await onceDatabaseAnswers(() =>
    updateAiBusy(target.provider.id, job, (current) => {
      const answered = busyAfterAnswer(current, sentAt.getTime());
      return { next: answered.next, result: answered.ended };
    }),
  );
  if (ended?.heldSince) {
    const { provider, baseUrl } = busyTarget(target);
    console.log(
      `[worker] ${job} provider "${provider}" (${baseUrl}) has room again after being busy for ` +
        `${formatDuration(Date.now() - ended.heldSince.getTime())}; resuming the work held for it`,
    );
  }
}
