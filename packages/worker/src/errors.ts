import type { AiWaitReason } from "@rainbot/db";

export class UnrecoverableTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnrecoverableTaskError";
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
