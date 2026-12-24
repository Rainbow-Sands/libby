import { isDatabaseUnreachable } from "@rainbot/db";
import type { RecordingSession } from "./recording.ts";
import {
  Events,
  type Client,
  type Guild,
  type VoiceBasedChannel,
  type VoiceState,
} from "discord.js";

// Why a /start ended before Libby recorded anyone. "away": the database didn't
// answer in time. "gone": she is no longer in the server. The last three only
// once the session is open, while she is on her way into voice: "unjoinable"
// when she gave up, "denied" when she isn't allowed in any more, "closed" when
// the session was closed elsewhere.
export type StartEnd =
  | "stopped"
  | "empty"
  | "removed"
  | "away"
  | "gone"
  | "unjoinable"
  | "denied"
  | "closed";

export class StartEndedError extends Error {
  readonly reason: StartEnd;

  constructor(reason: StartEnd, options?: ErrorOptions) {
    super(`the /start was ended: ${reason}`, options);
    this.name = "StartEndedError";
    this.reason = reason;
  }
}

// Another /start or recovery came first. On another try it is known whether that
// one records.
export class OvertakenError extends Error {}

// Another /start took over the session of an earlier try of this one, so its ids
// are used up.
export class SessionTakenError extends OvertakenError {}

// How long a /start may take in all, from the command on.
export const START_WAIT_MS = 2 * 60_000;
// How long the database may take to answer before people hear that Libby waits.
export const SLOW_ANSWER_MS = 10_000;
const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000];

// The /starts under way, by server. None of them records yet.
const attempts = new Map<string, Set<StartAttempt>>();

// Ends every /start under way in the server. Returns whether there was one.
export function endStarts(guildId: string, reason: StartEnd): boolean {
  const ended = [...(attempts.get(guildId) ?? [])];
  for (const attempt of ended) attempt.end(reason);
  return ended.length > 0;
}

const watched = new WeakSet<Client>();

// One listener for all of them, for good: any number of people may use /start.
function watchClient(client: Client): void {
  if (watched.has(client)) return;
  watched.add(client);
  client.on(Events.VoiceStateUpdate, (_old: VoiceState, state: VoiceState) => {
    for (const attempt of startsUnderWay(state.guild.id)) attempt.voiceChanged();
  });
  client.on(Events.GuildDelete, (guild: Guild) => void endStarts(guild.id, "gone"));
}

// What a /start came to for someone who used /stop: it was stopped, or records
// all the same because they may not stop it, or never began.
export type StartResult = "stopped" | RecordingSession | null;

// Those that were given and don't record yet. A /stop given now is meant for them.
export function startsUnderWay(guildId: string): StartAttempt[] {
  return [...(attempts.get(guildId) ?? [])];
}

// Once no /start is under way in the server any more: each has recorded or ended.
export async function startsSettled(guildId: string): Promise<void> {
  await Promise.all([...(attempts.get(guildId) ?? [])].map(({ closed }) => closed));
}

// One /start, from the command until Libby records. Create it before anything is
// awaited: which of /start and /stop was given first is what counts. Whatever would end a
// recording ends it too: /stop, a removal, or an empty voice channel. Nobody may
// be recorded after that, so ask check() right before recording, with nothing in
// between.
export class StartAttempt {
  #reason: StartEnd | null = null;
  #over = Promise.withResolvers<void>();
  #closed = Promise.withResolvers<void>();
  readonly closed = this.#closed.promise;
  // Who used /stop since.
  readonly #askers: string[] = [];
  #mayStop: ((userId: string) => boolean) | null = null;
  // The database can't be reached, so it can't say who may stop this.
  #away = false;
  readonly #result = Promise.withResolvers<StartResult>();
  #timeLimit: ReturnType<typeof setTimeout>;
  readonly #deadline = performance.now() + START_WAIT_MS;
  readonly #guildId: string;
  readonly #channel: VoiceBasedChannel | null;
  readonly #tellWaiting: () => Promise<void>;
  // Set once tellWaiting was called, and settles with it. It must not reject.
  #telling: Promise<void> | null = null;

  // Without a voice channel, only something else ends it.
  constructor(
    client: Client,
    guildId: string,
    channel: VoiceBasedChannel | null,
    tellWaiting: () => Promise<void>,
  ) {
    this.#guildId = guildId;
    this.#channel = channel;
    this.#tellWaiting = tellWaiting;
    this.#timeLimit = setTimeout(() => this.end("away"), START_WAIT_MS);
    const others = attempts.get(guildId) ?? new Set();
    attempts.set(guildId, others.add(this));
    watchClient(client);
  }

  // Whether people were told that Libby waits.
  get waited(): boolean {
    return this.#telling !== null;
  }

  // Someone used /stop. Resolves as soon as it is known what became of this.
  stop(userId: string): Promise<StartResult> {
    this.#askers.push(userId);
    this.#decide();
    return this.#result.promise;
  }

  // Once it is known who may stop this recording.
  allow(mayStop: (userId: string) => boolean): void {
    this.#mayStop = mayStop;
    this.#decide();
  }

  // Until it is known who may, anyone may while the database is away: nothing is
  // recorded yet, and a /stop must not wait for that.
  #decide(): void {
    const mayStop = this.#mayStop ?? (() => this.#away);
    if (this.#askers.some(mayStop)) this.end("stopped");
  }

  // Once Libby records, with the session, or when the /start is over. Only the
  // first time counts.
  close(session: RecordingSession | null = null): void {
    this.#result.resolve(session);
    clearTimeout(this.#timeLimit);
    this.#closed.resolve();
    const guildId = this.#guildId;
    const others = attempts.get(guildId);
    others?.delete(this);
    if (others?.size === 0) attempts.delete(guildId);
  }

  // The first reason stays.
  end(reason: StartEnd): void {
    this.#reason ??= reason;
    if (this.#reason === "stopped") this.#result.resolve("stopped");
    this.#over.resolve();
  }

  // Throws StartEndedError when Libby may not record any more.
  check(): void {
    if (!this.#hasPeople()) this.end("empty");
    if (this.#reason) throw new StartEndedError(this.#reason);
  }

  // Runs step again for as long as the database can't be reached. Rejects with a
  // StartEndedError as soon as the /start is over, without waiting for a step
  // that hangs: that one is stopped by check().
  async whenReachable<T>(step: () => Promise<T>): Promise<T> {
    const over = this.#over.promise.then(() => this.check() as never);
    over.catch(() => undefined);
    try {
      for (let tries = 0; ; tries++) {
        this.check();
        const running = step();
        running.catch(() => undefined);
        try {
          return await Promise.race([running, over]);
        } catch (error) {
          const overtaken = error instanceof OvertakenError;
          if (!overtaken && !isDatabaseUnreachable(error)) throw error;
          if (!this.#telling) console.error("[start] the database is away, trying again:", error);
          if (!overtaken) this.#tell();
        }
        const delay = RETRY_DELAYS_MS[Math.min(tries, RETRY_DELAYS_MS.length - 1)]!;
        await this.#pause(Math.min(delay, this.#deadline - performance.now()));
      }
    } finally {
      // So that it can't come after what is said next.
      await this.#telling;
    }
  }

  // Runs what asks the database, and has people told that Libby waits when no
  // answer comes for a while.
  async asking<T>(step: () => Promise<T>): Promise<T> {
    const slow = setTimeout(() => {
      this.#tell();
    }, SLOW_ANSWER_MS);
    try {
      return await step();
    } finally {
      clearTimeout(slow);
    }
  }

  #tell(): void {
    this.#away = true;
    this.#decide();
    if (this.#reason) return;
    this.#telling ??= this.#tellWaiting();
  }

  async #pause(ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pause = new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)));
    await Promise.race([pause, this.#over.promise]);
    clearTimeout(timer);
  }

  #hasPeople(): boolean {
    const channel = this.#channel;
    if (!channel) return true;
    if (!channel.guild.channels.cache.has(channel.id)) return false;
    return [...channel.members.values()].some((member) => !member.user.bot);
  }

  // Someone came, left or moved.
  voiceChanged(): void {
    if (!this.#hasPeople()) this.end("empty");
  }
}
