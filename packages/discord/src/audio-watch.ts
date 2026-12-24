import type { GuildMember, VoiceState } from "discord.js";

export const DEAFENED_WARNING =
  "⚠️ Libby is server-deafened, so she can't hear anyone and nothing is being recorded. Undeafen her to go on recording.";
export const unheardWarning = (minutes: number) =>
  `⚠️ Libby hasn't heard anyone for ${minutes} minutes. If you've been talking, it isn't being recorded. Use \`/stop\` and then \`/start\` to have her join again.`;

// How long nobody is heard before Libby thinks that it may be her: sooner when
// she hasn't heard anyone at all on this connection, since a table that was
// heard before may be quiet on purpose.
export const NEVER_HEARD_MS = 5 * 60_000;
export const HEARD_BEFORE_MS = 15 * 60_000;
// How long she listens after connecting again before she says so.
export const AFTER_RECONNECT_MS = 2 * 60_000;
export const LOOK_EVERY_MS = 10_000;

export interface AudioWatchOptions {
  // Libby's own voice state, null when it isn't known.
  bot: () => Pick<VoiceState, "serverDeaf"> | null;
  // Everyone in the voice channel, bots included.
  people: () => Pick<GuildMember, "user" | "voice">[];
  // Whether her voice connection stands.
  connected: () => boolean;
  // Whether she would also record whoever speaks. Asking must change nothing.
  recording: () => boolean;
  // Asks for a new voice connection without a word, in the same session. Returns
  // false if that has to wait.
  reconnect: () => boolean;
  // Posts the warning, for as long as it is wanted. Must not reject.
  warn: (message: string, wanted: () => boolean) => void;
}

export interface AudioWatch {
  // Audio that can be recorded came in.
  heard: () => void;
  stop: () => void;
}

/**
 * Notices when Libby is in voice but gets no audio, which nothing else shows.
 *
 * It only counts while someone who isn't muted is there, from the last audio of
 * anybody. The first remedy is a new voice connection, once until somebody is
 * heard again. If that doesn't help, people are told, also once.
 */
export function watchForAudio({
  bot,
  people,
  connected,
  recording,
  reconnect,
  warn,
}: AudioWatchOptions): AudioWatch {
  let stopped = false;
  // Since when somebody could have been heard, but wasn't.
  let quietSince = performance.now();
  let heardBefore = false;
  let reconnectedAt: number | null = null;
  // Whether that connection was seen working since.
  let back = true;
  let warned = false;
  let deafened = false;
  // Counts what was heard, so that no warning is posted after it.
  let hearings = 0;

  const someoneCanTalk = () =>
    people().some(
      ({ user, voice }) => !user.bot && !voice.selfMute && !voice.serverMute && !voice.suppress,
    );

  const isDeaf = () => bot()?.serverDeaf === true;

  const look = () => {
    const now = performance.now();
    if (!recording()) {
      // On its way back from reconnect(), which is part of the same silence.
      if (!back && now - reconnectedAt! < AFTER_RECONNECT_MS) return;
      // Whatever was heard before says nothing about the next connection. When she only
      // waited for people to come back, it is still the same one.
      if (!connected()) heardBefore = false;
      quietSince = now;
      return;
    }
    back = true;
    const wasDeafened = deafened;
    deafened = isDeaf();
    if (deafened && !wasDeafened) warn(DEAFENED_WARNING, () => !stopped && isDeaf());
    if (deafened || !someoneCanTalk()) {
      quietSince = now;
      return;
    }
    const quietMs = now - quietSince;
    if (warned || quietMs < (heardBefore ? HEARD_BEFORE_MS : NEVER_HEARD_MS)) return;
    if (reconnectedAt === null) {
      if (!reconnect()) return;
      reconnectedAt = now;
      back = false;
      return;
    }
    if (now - reconnectedAt < AFTER_RECONNECT_MS) return;
    warned = true;
    const before = hearings;
    warn(unheardWarning(Math.floor(quietMs / 60_000)), () => !stopped && hearings === before);
  };
  const timer = setInterval(() => {
    try {
      look();
    } catch (error) {
      // It would take down the bot, and every recording with it.
      console.error("[session] could not check whether anyone is heard:", error);
    }
  }, LOOK_EVERY_MS);

  return {
    heard: () => {
      hearings++;
      quietSince = performance.now();
      heardBefore = true;
      reconnectedAt = null;
      back = true;
      warned = false;
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
