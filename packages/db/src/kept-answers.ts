import { and, eq } from "drizzle-orm";
import { db } from "./client.ts";
import { processingRuns } from "./schema.ts";
import type { SessionLedger } from "./session-notes.ts";
import type { DetectedTurn } from "./speaker-turns.ts";

// What a model answered a run's step when storing what came of it failed.
// The next try uses it instead of asking, and paying, again. It belongs to one
// run and one step of it, and goes once the step is stored, the run ends, or
// the run goes back for new names.
export type KeptAnswer =
  // Written from the transcript with this sha256, and only good for that one.
  | { step: "summarizing"; transcriptSha256: string; ledger: SessionLedger }
  // Each voice's embedding too, when it got that far.
  | {
      step: "detecting";
      turns: DetectedTurn[];
      embeddings: [speaker: string, embedding: number[] | null][] | null;
    };

// Only while the run is still at that step: it may have ended meanwhile.
export async function keepAnswer(runId: string, answer: KeptAnswer): Promise<void> {
  await db
    .update(processingRuns)
    .set({ keptAnswer: answer })
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, answer.step)));
}

export async function getKeptAnswer<Step extends KeptAnswer["step"]>(
  runId: string,
  step: Step,
): Promise<Extract<KeptAnswer, { step: Step }> | null> {
  const [run] = await db
    .select({ answer: processingRuns.keptAnswer })
    .from(processingRuns)
    .where(and(eq(processingRuns.id, runId), eq(processingRuns.status, step)));
  const answer = run?.answer;
  return answer?.step === step ? (answer as Extract<KeptAnswer, { step: Step }>) : null;
}
