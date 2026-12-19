export class UnrecoverableTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnrecoverableTaskError";
  }
}

// No model is set for a job, so the work cannot start yet. It is not a failure:
// processing runs wait for an admin to pick one rather than spend retries.
export class ModelNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelNotConfiguredError";
  }
}
