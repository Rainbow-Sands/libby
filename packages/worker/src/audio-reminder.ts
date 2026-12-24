import { createHash } from "node:crypto";
import type { AudioReminder, AudioReminderSession } from "@rainbot/db";
import { postMessage, recentMessages, sessionPage } from "./notify.ts";

const MESSAGE_CHARACTERS = 2_000; // Discord takes no more.
const SESSIONS_PER_MESSAGE = 10;
const BEGINS = "Libby hasn't written up ";

function day(date: Date, month: "long" | "short", timeZone = "UTC"): string {
  return new Intl.DateTimeFormat("en-US", { month, day: "numeric", timeZone }).format(date);
}

export function reminderMessage(
  reminder: Pick<AudioReminder, "campaignId" | "timeZone">,
  sessions: AudioReminderSession[],
): string {
  const lines = sessions.map((session) => ({
    // As the web app names a session without a title (sessionTitle).
    name:
      session.title ??
      `Session ${session.number} · ${day(session.startedAt, "short", reminder.timeZone ?? undefined)}`,
    until: day(new Date(`${session.until}T00:00:00Z`), "long"),
    url: sessionPage(reminder.campaignId, session.id),
  }));
  const [first] = lines;
  if (first && lines.length === 1) {
    return `${BEGINS}${first.name} yet, because this campaign has no active subscription. She has all of its audio until ${first.until}. After that some may be gone, and she can't write up what's missing. ${first.url}`;
  }
  return [
    `${BEGINS}these sessions yet, because this campaign has no active subscription. After the date shown some of their audio may be gone, and she can't write up what's missing.`,
    // Without the brackets Discord would show a preview for each.
    ...lines.map(({ name, until, url }) => `${name}: until ${until} <${url}>`),
  ].join("\n");
}

// Tells the channel, and gives each batch of session ids that it has been told
// of to `told`. A send whose answer was lost is found in the channel the next
// time, so nobody is told twice.
export async function sendAudioReminder(
  reminder: AudioReminder,
  told: (sessionIds: string[]) => Promise<void>,
): Promise<void> {
  const earlier = (await recentMessages(reminder.channelId)).filter((content) =>
    content.startsWith(BEGINS),
  );
  const isIn = ({ id }: AudioReminderSession) => {
    const url = sessionPage(reminder.campaignId, id);
    return earlier.some((content) => content.split(/[\s<>]+/).includes(url));
  };
  await told(reminder.sessions.filter(isIn).map(({ id }) => id));
  const left = reminder.sessions.filter((session) => !isIn(session));
  while (left.length > 0) {
    let count = Math.min(left.length, SESSIONS_PER_MESSAGE);
    while (
      count > 1 &&
      reminderMessage(reminder, left.slice(0, count)).length > MESSAGE_CHARACTERS
    ) {
      count--;
    }
    const batch = left.splice(0, count);
    const ids = batch.map(({ id }) => id);
    const nonce = createHash("sha256").update(`audio:${ids.join()}`).digest("hex").slice(0, 25);
    await postMessage(reminder.channelId, reminderMessage(reminder, batch), nonce);
    await told(ids);
  }
}
