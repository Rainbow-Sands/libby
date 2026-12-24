import type { Client } from "discord.js";
import {
  isDatabaseUnreachable,
  isRecordingOpen,
  getRecoverableSessionsForGuild,
  isRecordedElsewhere,
  RecordingAlreadyOpenError,
  RecordingIdUsedError,
  type CreateRecordingSessionInput,
} from "@rainbot/db";
import { beginSessionShutdown, startRecordingSession } from "@rainbot/worker";
import { tryRecoveryNow } from "./pending-recovery.ts";
import { closeRecordingNotice } from "./recording-notice.ts";
import {
  getActiveSession,
  noteReplaced,
  type RecordingSession,
  setTakenOver,
  wasRecordedHere,
} from "./recording.ts";
import { OvertakenError, SessionTakenError } from "./start-attempt.ts";
import { SAVING_NOTE } from "./stop-outcome.ts";

type NewRecording = CreateRecordingSessionInput & { guildId: string; runId: string };

// A /start whose database connection went silent may keep the next one in its
// server waiting for this long: nothing more may ever be heard of it.
export const TURN_LIMIT_MS = 5_000;

// A slow database takes longer, and then a /start is never cut short, or people
// who try again would keep cutting off each other. So it gets the time of this
// many answers, more than it has to wait for.
const TURN_ANSWERS = 40;

const LOOK_MS = 1_000;

interface Turn {
  // From performance.now(): the clock may be set meanwhile.
  since: number;
  done: Promise<void>;
  finish: () => void;
  // It went ahead of a silent one. No other goes ahead of it: it ends by itself,
  // at the latest when a query of its own reaches its time limit (limitQueries).
  wentAhead: boolean;
  // The next /start went ahead: this one may change nothing more, or it could
  // take over from the new recording.
  over: boolean;
}

// Two /starts in a server have their turn one after the other.
const turns = new Map<string, Turn>();

async function takeTurn(guildId: string): Promise<Turn> {
  let wentAhead = false;
  for (let current; (current = turns.get(guildId)); ) {
    await finishedOrSilent(guildId, current);
    if (turns.get(guildId) !== current) continue;
    current.over = true;
    wentAhead = true;
    console.error(`[start] a /start in ${guildId} gets no answer, letting the next one go ahead`);
    break;
  }
  const { promise: done, resolve: finish } = Promise.withResolvers<void>();
  const turn: Turn = { since: performance.now(), done, finish, wentAhead, over: false };
  turns.set(guildId, turn);
  return turn;
}

// Waits until the turn is over, or the database answers others so fast that this
// one must have lost its connection.
async function finishedOrSilent(guildId: string, turn: Turn): Promise<void> {
  if (turn.wentAhead) return turn.done;
  let answerMs = Infinity;
  const ask = () => {
    const asked = performance.now();
    getRecoverableSessionsForGuild(guildId).then(
      () => (answerMs = Math.min(answerMs, performance.now() - asked)),
      () => undefined,
    );
  };
  const limit = () => Math.max(TURN_LIMIT_MS, TURN_ANSWERS * answerMs);
  let nextAsk = 0;
  while (performance.now() - turn.since < limit()) {
    // Again when there is no answer, as that connection may be silent too.
    if (answerMs === Infinity && performance.now() >= nextAsk) {
      ask();
      nextAsk = performance.now() + TURN_LIMIT_MS;
    }
    if (await finishedWithin(turn, LOOK_MS)) return;
  }
}

async function finishedWithin(turn: Turn, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
  const finished = await Promise.race([turn.done.then(() => true), limit]);
  clearTimeout(timer);
  return finished;
}

// Opens a session in the database, then calls attach at once, which starts the
// recording. Returns false, having written nothing, when Libby is recording in
// the server already. Any other session still open there is only waiting to be
// saved, and goes on with that by itself. When it rejects, the session may have
// been opened all the same. Safe to repeat with the same ids.
export async function openRecording(
  client: Client,
  input: NewRecording,
  attach: () => void,
  // Ends what Libby still holds here, if it may give way to the new recording.
  // Calls `check` right before that. Says whether it did.
  makeWay: (active: RecordingSession, check: () => void) => Promise<boolean> = async () => false,
): Promise<boolean> {
  const turn = await takeTurn(input.guildId);
  try {
    const active = getActiveSession(input.guildId);
    if (active && !(await makeWay(active, () => checkTurn(turn)))) return false;
    if (getActiveSession(input.guildId)) return false;
    return await open(client, input, attach, turn);
  } finally {
    turn.finish();
    if (turns.get(input.guildId) === turn) turns.delete(input.guildId);
  }
}

async function open(
  client: Client,
  input: NewRecording,
  attach: () => void,
  turn: Turn,
): Promise<boolean> {
  const { guildId } = input;
  for (let attempt = 0; ; attempt++) {
    try {
      await startRecordingSession(input);
      break;
    } catch (error) {
      if (isDatabaseUnreachable(error)) throw error;
      // An earlier try got through, and only its answer was lost.
      if (await isRecordingOpen(input.id, input.runId)) break;
      // Meanwhile another /start took over the session of that try.
      if (error instanceof RecordingIdUsedError) {
        throw new SessionTakenError("another /start took over", { cause: error });
      }
      if (!(error instanceof RecordingAlreadyOpenError)) throw error;
      checkTurn(turn);
      // Recovery may have got back to the earlier recording meanwhile.
      if (getActiveSession(guildId) || attempt === MAX_TAKEOVERS) return false;
      if (!(await takeOver(client, guildId, turn))) return false;
    }
  }
  // Nothing may come between this and attach.
  checkTurn(turn);
  if (getActiveSession(guildId)) throw new OvertakenError("another recording began meanwhile");
  attach();
  for (const id of takenIn.get(guildId) ?? []) noteReplaced(id);
  takenIn.delete(guildId);
  return true;
}

function checkTurn(turn: Turn): void {
  if (turn.over) throw new OvertakenError("the next /start went ahead");
}

// The sessions taken over in a server since it was last recorded: the /start that
// did it may need more than one try, or fail and leave it to the next.
const takenIn = new Map<string, Set<string>>();

// A session cut off by a lost connection can still turn up in the database.
const MAX_TAKEOVERS = 3;

// Moves on what the database still calls recording though nothing records it: a
// session whose stop didn't reach the database yet, one whose /start failed, or
// one recovery can't get back to. Whoever is closing it carries on. Returns
// false when Libby records one of them after all, here or in another process.
async function takeOver(client: Client, guildId: string, turn: Turn): Promise<boolean> {
  const sessions = (await getRecoverableSessionsForGuild(guildId)).filter(
    ({ status }) => status === "recording",
  );
  for (const { id } of sessions) {
    if (wasRecordedHere(id) || !(await isRecordedElsewhere(id, process.uptime()))) continue;
    console.error(`[start] ${guildId}:${id} is being recorded by another process`);
    return false;
  }
  const waiting = takenIn.get(guildId) ?? new Set();
  takenIn.set(guildId, waiting);
  const corrected: Promise<unknown>[] = [];
  for (const { id, runId } of sessions) {
    // Nothing may come between these and noting it.
    checkTurn(turn);
    if (getActiveSession(guildId)) return false;
    // First, so that recovery doesn't rejoin voice for it meanwhile.
    setTakenOver(id, "starting");
    try {
      await beginSessionShutdown(id, runId);
      setTakenOver(id, "done");
    } catch (error) {
      setTakenOver(id, null);
      throw error;
    }
    waiting.add(id);
    console.log(`[start] ${guildId}:${id} no longer records, saving it in the background`);
    // Its notice must not go on saying that Libby records, beside the new one.
    // Whoever closes it corrects that too, once it gets to it.
    corrected.push(closeRecordingNotice(client, runId, SAVING_NOTE, { onlyIfSaying: [] }));
  }
  // Recovery may be waiting for its next try, whose word on the notice is the last.
  if (sessions.length) void Promise.all(corrected).then(() => tryRecoveryNow(guildId));
  return true;
}
