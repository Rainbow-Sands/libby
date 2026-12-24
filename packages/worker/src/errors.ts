import {
  aiHeldJob,
  type AiHeldJob,
  type AiProviderWaitReason,
  type AiWaitReason,
} from "@rainbot/db";

export class UnrecoverableTaskError extends Error {
  // For a message that quotes what a model answered: errorForLog prints this instead.
  readonly messageForLog?: string;

  constructor(message: string, messageForLog?: string) {
    super(message);
    this.name = "UnrecoverableTaskError";
    if (messageForLog !== undefined) this.messageForLog = messageForLog;
  }
}

// The transcription server answered with a status worth trying again (a 5xx
// that is not an outage, 408, 409, 425, or a lone 429). pg-boss retries it;
// the status is kept for the retry's log line.
export class TranscriptionServerError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "TranscriptionServerError";
    this.status = status;
  }
}

// A request too big for the model's context window (contextOverflow in
// context-overflow.ts). Retrying the same request can't fix it, so it fails
// at once like any unrecoverable task; an admin picks a model with a larger
// context, then runs it again. The message is what the run stores, and the
// web app's describeSessionFailure reads the model and sizes from it, so
// keep its wording in step with that. No stack is stored for it
// (session-worker.ts errorMessage): the cause is known and the trace adds
// nothing.
export class ContextOverflowError extends UnrecoverableTaskError {
  readonly model: string;
  readonly contextTokens: number | null;
  readonly requestTokens: number | null;

  constructor(
    model: string,
    sizes: { contextTokens: number | null; requestTokens: number | null },
    providerSaid: string,
  ) {
    super(
      `Context overflow on ${model}: ${contextOverflowSizes(sizes)}. Provider said${providerSaid}`,
    );
    this.name = "ContextOverflowError";
    this.model = model;
    this.contextTokens = sizes.contextTokens;
    this.requestTokens = sizes.requestTokens;
  }
}

function contextOverflowSizes({
  contextTokens,
  requestTokens,
}: {
  contextTokens: number | null;
  requestTokens: number | null;
}): string {
  if (contextTokens && requestTokens) {
    return `the request needed ${requestTokens} tokens and the model's context holds ${contextTokens}`;
  }
  if (contextTokens) return `the model's context holds ${contextTokens} tokens`;
  if (requestTokens) return `the request needed ${requestTokens} tokens`;
  return "the request did not fit the model's context";
}

// A clip's audio isn't in the bucket. The message is stored as it is: the
// database reads it (clipAudioNotFoundSql).
export class ClipAudioNotFoundError extends UnrecoverableTaskError {
  constructor(message: string) {
    super(message);
    this.name = "ClipAudioNotFoundError";
  }
}

// A recording of the whole table that no retry can read: ffmpeg refused it, or
// storage doesn't have it. The message is what the run stores.
export class RoomRecordingError extends UnrecoverableTaskError {
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = "RoomRecordingError";
    this.cause = cause;
  }
}

// A player's track that storage doesn't have.
export class TrackGoneError extends UnrecoverableTaskError {
  constructor(cause: unknown) {
    super("The track is no longer in storage");
    this.name = "TrackGoneError";
    this.cause = cause;
  }
}

// ffmpeg failing on an upload for a reason other than the file being
// unreadable: finding the silences, joining a voice's turns or cutting a clip,
// or a decode that was killed or that the disk failed. This is about the
// attempt, not the file, and pg-boss retries it.
export class FfmpegStepError extends Error {
  readonly step: "decode" | "silencedetect" | "voice" | "cut";

  constructor(step: FfmpegStepError["step"], cause: Error) {
    super(`${step}: ${cause.message}`, { cause });
    this.name = "FfmpegStepError";
    this.step = step;
  }
}

// The AI settings stop a job from starting: no model is set for it, the
// transcription model cannot transcribe audio, or the provider refuses
// Libby's key. Waiting longer or resending the same request cannot fix that
// and it is not the work's fault, so the work waits (see processRun and
// transcribeOne) until an admin changes the settings, then carries on.
export class AiConfigurationError extends Error {
  readonly reason: AiWaitReason;
  // Which provider and model, when one was picked, for the logs.
  readonly provider: string | null;
  readonly model: string | null;

  constructor(
    reason: AiWaitReason,
    message: string,
    target?: { provider: string; model: string },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AiConfigurationError";
    this.reason = reason;
    this.provider = target?.provider ?? null;
    this.model = target?.model ?? null;
  }
}

// The provider a job needs cannot be reached: connections are refused, its
// name does not resolve, the connection times out, or a gateway in front of
// it answers 502, 503 or 504. Like a settings problem, retrying on the queue's
// schedule only spends attempts, so the work is held (see outage.ts) until a
// probe finds the provider answering again. `delaySeconds` is set when the
// outage was already known and says when to look again; `outageSince` is when
// the outage began, for the upper bound on holding work. A provider that keeps
// answering 429 is held the same way, with a busy reason (see busy.ts), and
// `outageSince` is when it became busy. `job` is the job whose requests
// failed: outages and busy periods are kept per provider and job, since
// each job asks a different endpoint. A provider that was connected to but
// took longer than its timeout (AI_REQUEST_TIMEOUT_SECONDS) to answer is
// `slow`: up, working, just slower than the timeout. It is held with a busy
// reason too, but with no shared state: the work tries again shortly, a few
// times in a row at most (see outage.ts's slowHold).
export class AiServiceUnavailableError extends AiConfigurationError {
  readonly job: AiHeldJob;
  readonly providerId: string;
  readonly baseUrl: string;
  readonly delaySeconds: number | null;
  readonly outageSince: Date | null;
  readonly slow: boolean;

  constructor(
    reason: AiProviderWaitReason,
    message: string,
    target: { providerId: string; baseUrl: string; provider: string; model: string },
    options?: ErrorOptions & { delaySeconds?: number; outageSince?: Date; slow?: boolean },
  ) {
    super(reason, message, target, options);
    this.name = "AiServiceUnavailableError";
    this.job = aiHeldJob(reason);
    this.providerId = target.providerId;
    this.baseUrl = target.baseUrl;
    this.delaySeconds = options?.delaySeconds ?? null;
    this.outageSince = options?.outageSince ?? null;
    this.slow = options?.slow ?? false;
  }
}
