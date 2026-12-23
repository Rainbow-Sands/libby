import { sql, type SQL } from "drizzle-orm";
import type { BillingBasis, SessionStatus } from "./domain.ts";
import { sessions } from "./schema.ts";

type LaterRunStep = "detecting" | "transcribing" | "summarizing";

// The session status for a run moving to a processing step. A session that
// already finished stays done while a later run (a regeneration,
// re-transcription or failed-clip retry) works on it: its recap, title and
// artifacts stay current until that run publishes, so players keep reading
// them, and the session page shows the run as a notice (`regeneration` on
// SessionDetail). A session that never finished takes the step. For an update
// of `sessions`.
export function laterRunSessionStatus(step: LaterRunStep): SQL<SessionStatus> {
  return sql<SessionStatus>`case when ${sessions.status} = 'done' then 'done' else ${step} end`;
}

// What starting a run writes on its session. A failed session gave its trial
// slot back, so running it again takes one like any other session, or waits
// (claimInference); a finished one keeps its own.
export function laterRunSession(step: LaterRunStep) {
  return {
    status: laterRunSessionStatus(step),
    billingBasis: sql<BillingBasis | null>`case when ${sessions.status} = 'failed' then null
      else ${sessions.billingBasis} end`,
  };
}
