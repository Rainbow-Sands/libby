import { Events, type Client, type GuildBasedChannel, type VoiceState } from "discord.js";

// Who is in the voice channel, set against who was there during the session:
// someone who was, nobody, or only people who weren't.
export type Company = "known" | "empty" | "strangers";

// "unsure": nobody there is known, but it isn't certain that everyone from the
// session is.
export type CompanyFound = Company | "unsure";

export interface SessionCompany {
  who: () => Company;
  // Whether this person was there during the session.
  knows: (userId: string) => boolean;
  // Everyone who was there during the session.
  people: () => Iterable<string>;
  // Counts these people as part of the session, whether they are there or not.
  meet: (userIds: Iterable<string>) => void;
  // Counts everyone in the channel now as part of the session, except those
  // noted as outsiders.
  admit: () => void;
  // Those there now whom the session never met came while Libby waited for its
  // people. Only being recorded makes them part of it.
  noteOutsiders: () => void;
  // Who is there now, bots aside.
  present: () => string[];
  // Whether there are people, and all of them such outsiders.
  onlyOutsiders: () => boolean;
  recorded: (userId: string) => void;
  // Discord began a new gateway session, and nobody saw who came meanwhile. For
  // this long, being in the channel makes someone part of the session only if
  // somebody from it is there too, as the bot may yet have to check who is.
  // Admitting everyone ends it.
  doubt: (ms: number) => void;
  stop: () => void;
}

export interface SessionCompanyOptions {
  // The voice channel the bot records in, or rejoins.
  channelId: () => string;
  // Whether the bot is in voice and recording. People who arrive while it is
  // away are not part of the session.
  recording: () => boolean;
  // The session's people after a restart. Whoever is in the channel now is then
  // not taken for one of them.
  known?: Iterable<string>;
  // Someone came, went or moved, or those there became part of the session.
  onChange: () => void;
}

export function humansIn(channel: GuildBasedChannel | undefined): string[] {
  if (!channel?.isVoiceBased()) return [];
  return [...channel.members].filter(([, member]) => !member.user.bot).map(([id]) => id);
}

export function companyOf(present: readonly string[], known: ReadonlySet<string>): Company {
  if (present.length === 0) return "empty";
  return present.some((id) => known.has(id)) ? "known" : "strangers";
}

/**
 * Remembers every person who was in the recorded channel while the bot was
 * recording, whether or not they spoke, so that a bot back from a long outage
 * can tell this session's people from a later, unrelated gathering.
 */
export function trackSessionCompany(
  client: Client,
  guildId: string,
  { channelId, recording, known: before, onChange }: SessionCompanyOptions,
): SessionCompany {
  const known = new Set<string>(before);
  const outsiders = new Set<string>();
  let doubtUntil = 0;
  let doubtTimer: ReturnType<typeof setTimeout> | undefined;

  const present = () => humansIn(client.guilds.cache.get(guildId)?.channels.cache.get(channelId()));
  const addPresent = () => {
    for (const id of present()) if (!outsiders.has(id)) known.add(id);
  };
  const admit = () => {
    doubtUntil = 0;
    addPresent();
  };
  const who = () => companyOf(present(), known);
  // Admits a newcomer along with those there.
  const meet = () => {
    if (!recording()) return;
    if (performance.now() >= doubtUntil) admit();
    else if (who() === "known") addPresent();
  };

  const onVoiceState = (_old: VoiceState, state: VoiceState) => {
    if (state.guild.id !== guildId) return;
    // Also when the bot itself was moved, to people it hasn't met.
    meet();
    onChange();
  };

  client.on(Events.VoiceStateUpdate, onVoiceState);
  if (!before) admit();
  return {
    who,
    knows: (userId) => known.has(userId),
    people: () => known,
    meet: (userIds) => {
      for (const id of userIds) known.add(id);
    },
    admit,
    noteOutsiders: () => {
      for (const id of present()) if (!known.has(id)) outsiders.add(id);
    },
    present,
    onlyOutsiders: () => {
      const here = present();
      return here.length > 0 && here.every((id) => outsiders.has(id) && !known.has(id));
    },
    recorded: (userId) => {
      if (outsiders.delete(userId)) known.add(userId);
    },
    doubt: (ms) => {
      // Not by the clock: set forward, it would admit a stranger at once.
      doubtUntil = performance.now() + ms;
      meet();
      // Those who came meanwhile may stay without another voice state from anyone.
      clearTimeout(doubtTimer);
      doubtTimer = setTimeout(() => {
        // It may still be a little short of it.
        doubtUntil = 0;
        meet();
        onChange();
      }, ms);
    },
    stop: () => {
      clearTimeout(doubtTimer);
      client.off(Events.VoiceStateUpdate, onVoiceState);
    },
  };
}
