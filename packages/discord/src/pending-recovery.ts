import { Events, type Client, type Guild, type VoiceState } from "discord.js";
import { OldVoicePlace } from "./old-voice-place.ts";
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
  // What recovery closed here since the restart, instead of resuming it.
  closed: ClosedSession[];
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
    if (shownIn) place.outlivedSession(since);
    const known = pending.get(guild.id);
    if (known) {
      known.shownIn = shownIn;
      continue;
    }
    pending.set(guild.id, {
      shownIn,
      stopRequests: [],
      removedFromVoice: false,
      place,
      // Recovery's first try, which ends with firstTryDone or endRecovery.
      tasks: new Set([newTask()]),
      closed: [],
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
// delay repeats. attempt must not reject. Resolves to whether it got done.
export async function keepTrying(
  guildId: string,
  delaysMs: readonly number[],
  attempt: () => Promise<boolean | "not-counted">,
): Promise<boolean> {
  const task = newTask();
  const recovery = pending.get(guildId);
  recovery?.tasks.add(task);
  try {
    let counted = 0;
    for (let tried = 0; counted < delaysMs.length; tried++) {
      const due = Date.now() + delaysMs[Math.min(tried, delaysMs.length - 1)]!;
      let result: boolean | "not-counted" = false;
      for (let early = true; early; ) {
        early = await wokenBefore(task, due);
        result = await attempt();
        if (result === true) return true;
        nextTry(task);
      }
      if (result === false) counted++;
    }
    return false;
  } finally {
    recovery?.tasks.delete(task);
    task.endTry();
  }
}

async function wokenBefore(task: PendingTask, due: number): Promise<boolean> {
  const woken = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, due - Date.now()));
    task.wake = () => {
      clearTimeout(timer);
      resolve(true);
    };
  });
  task.wake = () => {};
  return woken;
}

export function noteClosed(guildId: string, closed: ClosedSession): void {
  pending.get(guildId)?.closed.push(closed);
}

export interface TriedRecovery {
  // Whether nothing is left to try. It may still have been handed to
  // getUnfinishedShutdown, or have been resumed.
  settled: boolean;
  closed: readonly ClosedSession[];
}

// How long someone waits for the answer; the try goes on after that.
const TRY_WAIT_MS = 30_000;

// Tries what is left to recover in the server at once, because someone is
// waiting for it. Null when nothing is. Never rejects.
export async function tryRecoveryNow(guildId: string): Promise<TriedRecovery | null> {
  const recovery = pending.get(guildId);
  if (!recovery) return null;
  const tries = [...recovery.tasks].map((task) => {
    task.wake();
    return task.tried;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooLong = new Promise<void>((resolve) => (timer = setTimeout(resolve, TRY_WAIT_MS)));
  await Promise.race([Promise.all(tries), tooLong]);
  clearTimeout(timer);
  return { settled: recovery.tasks.size === 0, closed: recovery.closed };
}

// Returns false when the server has nothing left to recover.
export function requestStop(
  guildId: string,
  userId: string,
  sessionId: string | null = null,
): boolean {
  const recovery = pending.get(guildId);
  recovery?.stopRequests.push({ userId, sessionId });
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

type MayStop = (userId: string) => Promise<boolean>;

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
      if (await mayStop(request.userId)) return true;
    }
    return true;
  };
}
