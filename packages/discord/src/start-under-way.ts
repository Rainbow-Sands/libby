import type { RecordingSession } from "./recording.ts";

// The /starts that were given and don't record yet, by server. With a slow
// database that can take long, and a /stop given meanwhile is meant for them.
const underWay = new Map<string, Set<StartUnderWay>>();

export class StartStoppedError extends Error {}

// What a /start came to for someone who used /stop: it was stopped, or records
// all the same because they may not stop it, or never began.
export type StartResult = "stopped" | RecordingSession | null;

export function startsUnderWay(guildId: string): StartUnderWay[] {
  return [...(underWay.get(guildId) ?? [])];
}

// One /start, from the command until Libby records. Create it before anything
// else is awaited: what came first is what counts.
export class StartUnderWay {
  readonly #guildId: string;
  // Who used /stop since.
  readonly #askers: string[] = [];
  #mayStop: ((userId: string) => boolean) | null = null;
  #stopped = false;
  readonly #result = Promise.withResolvers<StartResult>();

  constructor(guildId: string) {
    this.#guildId = guildId;
    underWay.set(guildId, (underWay.get(guildId) ?? new Set()).add(this));
  }

  // Resolves as soon as it is known what became of it.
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

  // Ask it right before recording, with nothing in between: throws when someone
  // who may do so has stopped it.
  check(): void {
    if (this.#stopped) throw new StartStoppedError("someone used /stop before it recorded");
  }

  // The session once Libby records, or null when she won't.
  close(session: RecordingSession | null): void {
    const others = underWay.get(this.#guildId);
    others?.delete(this);
    if (others?.size === 0) underWay.delete(this.#guildId);
    this.#result.resolve(session);
  }

  #decide(): void {
    if (this.#stopped || !this.#mayStop || !this.#askers.some(this.#mayStop)) return;
    this.#stopped = true;
    this.#result.resolve("stopped");
  }
}
