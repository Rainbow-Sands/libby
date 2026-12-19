import {
  AI_JOBS,
  AI_REASONING_EFFORTS,
  type AiAssignmentInput,
  type AiJob,
  type AiProviderSummary,
  type AiReasoningEffort,
} from "@rainbot/db";
import { AI_JOB_LABELS, effortsFor, isAudioJob, providerFitsJob } from "$lib/ai-settings";

// Reads "<job>.provider", "<job>.model" and "<job>.effort" for the given jobs.
// A job whose provider is blank is left unset. Returns a message for the first
// field that doesn't make sense.
export function parseAssignments(
  formData: FormData,
  jobs: readonly AiJob[],
  providers: AiProviderSummary[],
): { assignments: AiAssignmentInput[] } | { message: string } {
  const assignments: AiAssignmentInput[] = [];
  for (const job of jobs) {
    const label = AI_JOB_LABELS[job].name;
    const providerId = String(formData.get(`${job}.provider`) ?? "");
    if (!providerId) continue;
    const provider = providers.find((candidate) => candidate.id === providerId);
    if (!provider) return { message: `${label}: that provider no longer exists.` };
    if (!providerFitsJob(provider.kind, job)) {
      return {
        message:
          job === "transcription"
            ? `${label}: ${provider.name} can't transcribe audio.`
            : `${label}: ${provider.name} can't do this job. Pick an OpenAI-compatible provider such as llama-swap or audio.cpp.`,
      };
    }
    const model = String(formData.get(`${job}.model`) ?? "").trim();
    if (!model || model.length > 200) return { message: `${label}: pick a model.` };
    const effortValue = String(formData.get(`${job}.effort`) ?? "");
    let reasoningEffort: AiReasoningEffort | null = null;
    if (effortValue && !isAudioJob(job)) {
      if (
        !AI_REASONING_EFFORTS.includes(effortValue as AiReasoningEffort) ||
        !effortsFor(provider.kind).includes(effortValue as AiReasoningEffort)
      ) {
        return { message: `${label}: ${provider.name} doesn't support that thinking level.` };
      }
      reasoningEffort = effortValue as AiReasoningEffort;
    }
    assignments.push({ job, providerId, model, reasoningEffort });
  }
  return { assignments };
}

export function isAiJob(value: unknown): value is AiJob {
  return AI_JOBS.includes(value as AiJob);
}

// The provider's own error, trimmed for a status line.
export function checkFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}
