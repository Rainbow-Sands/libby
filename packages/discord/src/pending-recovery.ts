import { Events, type Client, type Guild, type VoiceState } from "discord.js";
import { OldVoicePlace } from "./old-voice-place.ts";
import { justLeftVoice } from "./recording.ts";
import { endStarts } from "./start-attempt.ts";
import { markEarlierSessionsStopped } from "./stop-mark.ts";
import type { StopOutcome } from "./stop-outcome.ts";

// Servers whose sessions from before a restart are not recovered yet. Libby
// may still rejoin voice there, so whoever tells her to stop meanwhile is
// remembered, in memory only: recovery asks before it rejoins. Whether they
// may stop the recording is checked then, since the database is often what
// recovery is waiting for.
export interface StopRequest {
  userId: string;
  // The session of the notice whose button was clicked; null for /stop.
  sessionId: string | null;
  // Its place among all requests (requestsMade). The clock may be set back.
  nth: number;
}

interface PendingRecovery {
  stopRequests: StopRequest[];
  removedFromVoice: boolean;
  // Whether a leave may be Discord's own doing.
  place: OldVoicePlace;
  // The voice channel Discord showed her in last. Someone may have moved her
  // there while the database could not be told.
  shownIn: string | null;
  // What recovery has yet to get done here, and will try again.
  tasks: Set<PendingTask>;
  // Settles once Libby won't rejoin voice here any more. Recovery may still have
  // sessions to close.
  resumed: Promise<void>;
  settleResumed: () => void;
  // What recovery closed here since the restart, instead of resuming it.
  closed: ClosedSession[];
  // The sessions it is closing now, which it no longer resumes.
  closing: Set<string>;
  // How many /stop commands wait for the try under way, to tell everyone how it
  // went.
  waitingStops: number;
}

interface PendingTask {
  // Starts the next try now, if it is waiting for that.
  wake: () => void;
  // Settles once the try under way, or else the next one, is over.
  tried: Promise<void>;
  endTry: () => void;
}

export interface ClosedSession {
  sessionId: string;
  outcome: StopOutcome;
}

const pending = new Map<string, PendingRecovery>();

// Remembers what people ask of Libby in these servers, by default every one she
// is in, until endRecovery is called for each. since is when Discord first said
// who is in voice there. Called again for a server Discord only now tells about,
// it keeps what was asked before.
export function beginRecovery(
  client: Client,
  guilds: Iterable<Guild> = client.guilds.cache.values(),
  since = client.readyTimestamp ?? Date.now(),
): void {
  for (const guild of guilds) {
    const shownIn = voiceChannelOf(client, guild);
    const place = pending.get(guild.id)?.place ?? new OldVoicePlace();
    if (shownIn) place.outlivedSession(Math.max(0, Date.now() - since));
    const known = pending.get(guild.id);
    if (known) {
      known.shownIn = shownIn;
      continue;
    }
    let settleResumed!: () => void;
    const resumed = new Promise<void>((resolve) => (settleResumed = resolve));
    pending.set(guild.id, {
      resumed,
      settleResumed,
      shownIn,
      stopRequests: [],
      removedFromVoice: false,
      place,
      // Recovery's first try, which ends with firstTryDone or endRecovery.
      tasks: new Set([newTask()]),
      closed: [],
      closing: new Set(),
      waitingStops: 0,
    });
  }
  stopWatching ??= watchVoice(client);
}

function watchVoice(client: Client): () => void {
  const onVoiceState = (old: VoiceState, state: VoiceState) => {
    const recovery = state.id === client.user?.id && pending.get(state.guild.id);
    if (!recovery) return;
    if (state.channelId) {
      recovery.shownIn = state.channelId;
      // Muting or moving her leaves the place the old one.
      if (!old.channelId || old.sessionId !== state.sessionId) recovery.place.renewed();
    } else if (!recovery.place.mayBeDropped()) {
      recovery.removedFromVoice = true;
      // Whoever does that while a /start waits means it for that one too.
      if (old.channelId && !justLeftVoice(state.guild.id)) endStarts(state.guild.id, "removed");
      markEarlierSessionsStopped(state.guild.id);
    }
  };
  // Another new gateway session, while recovery is still waiting.
  const onNewSession = (shardId: number) => {
    for (const guild of client.guilds.cache.values()) {
      if (guild.shardId !== shardId || !voiceChannelOf(client, guild)) continue;
      pending.get(guild.id)?.place.outlivedSession();
    }
  };
  client.on(Events.VoiceStateUpdate, onVoiceState);
  client.on(Events.ShardReady, onNewSession);
  return () => {
    client.off(Events.VoiceStateUpdate, onVoiceState);
    client.off(Events.ShardReady, onNewSession);
  };
}

function voiceChannelOf(client: Client, guild: Guild): string | null {
  return (client.user && guild.voiceStates.cache.get(client.user.id)?.channelId) || null;
}

// The voice channel Libby was in when she restarted, as far as Discord knew.
export function lastShownIn(guildId: string): string | null {
  return pending.get(guildId)?.shownIn ?? null;
}

let stopWatching: (() => void) | null = null;

export function endRecovery(guildId: string): void {
  const recovery = pending.get(guildId);
  if (recovery) endTasks(recovery);
  pending.delete(guildId);
  if (pending.size > 0) return;
  stopWatching?.();
  stopWatching = null;
}

function newTask(): PendingTask {
  const task = { wake: () => {} } as PendingTask;
  nextTry(task);
  return task;
}

function nextTry(task: PendingTask): void {
  task.endTry?.();
  task.tried = new Promise((resolve) => (task.endTry = resolve));
}

function endTasks(recovery: PendingRecovery): void {
  const ended = [...recovery.tasks];
  recovery.tasks.clear();
  for (const task of ended) task.endTry();
}

// Call it once recovery has tried everything in the server once, after
// starting what it will try again.
export function firstTryDone(guildId: string): void {
  const recovery = pending.get(guildId);
  const [first] = recovery?.tasks ?? [];
  if (!first) return;
  recovery!.tasks.delete(first);
  first.endTry();
}

// Tries after each delay until attempt says it is done, and whenever
// tryRecoveryNow is called: such a try is an extra one, so the last comes no
// sooner. One that says "not-counted" is tried again, however often: the last
// delay repeats. After the last that counts, giveUp runs as part of it, so
// whoever waits for that try hears what became of the matter. Neither may
// reject. Resolves to whether it got done.
export async function keepTrying(
  guildId: string,
  delaysMs: readonly number[],
  attempt: () => Promise<boolean | "not-counted">,
  giveUp: () => Promise<void> | void = () => {},
): Promise<boolean> {
  const task = newTask();
  const recovery = pending.get(guildId);
  recovery?.tasks.add(task);
  try {
    let counted = 0;
    for (let tried = 0; counted < delaysMs.length; tried++) {
      const due = performance.now() + delaysMs[Math.min(tried, delaysMs.length - 1)]!;
      let result: boolean | "not-counted" = false;
      for (let early = true; early; ) {
        early = await wokenBefore(task, due);
        result = await attempt();
        if (result === true) return true;
        const last = !early && result === false && counted === delaysMs.length - 1;
        if (!last) nextTry(task);
      }
      if (result === false) counted++;
    }
    await giveUp();
    return false;
  } finally {
    recovery?.tasks.delete(task);
    task.endTry();
  }
}

async function wokenBefore(task: PendingTask, due: number): Promise<boolean> {
  const woken = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, due - performance.now()));
    task.wake = () => {
      clearTimeout(timer);
      resolve(true);
    };
  });
  task.wake = () => {};
  return woken;
}

// Call it once recovery has decided to close a session instead of resuming it.
// Returns what to call when that is over, whether it went well or not.
export function noteClosing(guildId: string, sessionId: string): () => void {
  const recovery = pending.get(guildId);
  recovery?.closing.add(sessionId);
  return () => void recovery?.closing.delete(sessionId);
}

// Every session here that was recording is recorded again, or closed.
export function nothingToResume(guildId: string): void {
  pending.get(guildId)?.settleResumed();
}

// For a new recording: tries at once to get back to an earlier one, which comes
// first, but doesn't wait for sessions that are only being closed. Never rejects.
export async function tryResumeNow(guildId: string): Promise<void> {
  await Promise.race([tryRecoveryNow(guildId), pending.get(guildId)?.resumed]);
}

// Returns whether a /stop is waiting to tell everyone.
export function noteClosed(guildId: string, closed: ClosedSession): boolean {
  const recovery = pending.get(guildId);
  recovery?.closed.push(closed);
  return Boolean(recovery?.waitingStops);
}

export interface TriedRecovery {
  // Whether nothing is left to try. It may still have been handed to
  // getUnfinishedShutdown, or have been resumed.
  settled: boolean;
  // The recordings it found and is still busy ending.
  closing: readonly string[];
  closed: readonly ClosedSession[];
}

// How long someone waits for the answer; the try goes on after that.
const TRY_WAIT_MS = 30_000;
// They hear that she is still at it after this long.
export const SAY_CHECKING_MS = 3_000;

// Waits for the result, and has something said meanwhile if it takes long.
export async function sayWhileWaiting<T>(
  result: Promise<T>,
  say: () => Promise<unknown>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), SAY_CHECKING_MS);
  });
  const isLate = await Promise.race([
    late,
    result.then(
      () => false,
      () => false,
    ),
  ]);
  clearTimeout(timer);
  // Before the result, which has the last word.
  if (isLate) await say();
  return result;
}

// Tries what is left to recover in the server at once, because someone is
// waiting for it. Null when nothing is. `tellsAll`: the caller will say
// publicly what became of the recording. Never rejects.
export async function tryRecoveryNow(
  guildId: string,
  { tellsAll = false } = {},
): Promise<TriedRecovery | null> {
  const recovery = pending.get(guildId);
  if (!recovery) return null;
  if (tellsAll) recovery.waitingStops++;
  const tries = [...recovery.tasks].map((task) => {
    task.wake();
    return task.tried;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<void>((resolve) => (timer = setTimeout(resolve, TRY_WAIT_MS)));
  await Promise.race([Promise.all(tries), tooLong]);
  clearTimeout(timer);
  if (tellsAll) recovery.waitingStops--;
  return {
    settled: recovery.tasks.size === 0,
    closing: [...recovery.closing],
    closed: recovery.closed,
  };
}

let requests = 0;
// How many requests to stop were made so far, in all servers.
export const requestsMade = () => requests;

// Returns false when the server has nothing left to recover.
export function requestStop(
  guildId: string,
  userId: string,
  sessionId: string | null = null,
): boolean {
  const recovery = pending.get(guildId);
  recovery?.stopRequests.push({ userId, sessionId, nth: requests++ });
  return recovery !== undefined;
}

// Whether the session must be closed instead of resumed: Libby was removed
// from voice, or someone asked her to stop whom mayStop lets. Asks about each
// request, including those that come in meanwhile, so nothing is missed when
// the caller rejoins right after a false.
export function stopWasAsked(
  guildId: string,
  sessionId: string,
  mayStop: MayStop,
): Promise<boolean> {
  return rememberStops(guildId)(sessionId, mayStop);
}

type MayStop = (userId: string, nth: number) => Promise<boolean>;

// The same question, which can still be asked once recovery has ended.
export function rememberStops(
  guildId: string,
): (sessionId: string, mayStop: MayStop) => Promise<boolean> {
  const recovery = pending.get(guildId);
  return async (sessionId, mayStop) => {
    if (!recovery) return false;
    for (let next = 0; !recovery.removedFromVoice; next++) {
      const request = recovery.stopRequests[next];
      if (!request) return false;
      if (request.sessionId !== null && request.sessionId !== sessionId) continue;
      if (await mayStop(request.userId, request.nth)) return true;
    }
    return true;
  };
}
