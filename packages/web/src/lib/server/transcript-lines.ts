import {
  getLeftOutClips,
  listTranscribedSegments,
  transcriptLineStats,
  transcriptLines,
  type SessionDetail,
  withoutClips,
  type TranscriptLine,
} from "@rainbot/db";
import { loadTranscriptArtifact } from "@rainbot/storage";
import type { TranscriptStats } from "$lib/transcript";

export interface SessionTranscriptLines {
  // Sorted, with character names left null; see withCharacters.
  lines: TranscriptLine[];
  // The time elapsed times count from: that of the first line, also when it
  // is hidden. Undefined with no lines.
  origin: string | undefined;
  // True while clips are still being transcribed into the live view.
  live: boolean;
  // For a live transcript, where the event stream picks up.
  cursor: Date | null;
}

// Paging through a long session reads a finished transcript from object storage
// once. Its lines are cached by content too: a run that goes back for new names
// writes its transcript again under the same artifact id.
const FINISHED_CACHE_SIZE = 8;
const finished = new Map<string, Promise<TranscriptLine[]>>();

function finishedLines(artifact: NonNullable<SessionDetail["transcriptArtifact"]>) {
  const key = `${artifact.id}:${artifact.sha256}`;
  let lines = finished.get(key);
  if (lines) {
    finished.delete(key);
  } else {
    lines = loadTranscriptArtifact(artifact).then((transcript) =>
      transcriptLines(transcript.segments, []),
    );
    lines.catch(() => finished.delete(key));
  }
  finished.set(key, lines);
  while (finished.size > FINISHED_CACHE_SIZE) {
    finished.delete(finished.keys().next().value!);
  }
  return lines;
}

// The finished transcript once aggregation has written one, otherwise the
// clips transcribed so far. Without the lines of voices left out in Who's who,
// from the moment that is saved: a finished transcript has them until it is
// rewritten, and shows them again if the voice is brought back before that.
export async function sessionTranscriptLines(
  session: Pick<SessionDetail, "id" | "transcriptArtifact">,
): Promise<SessionTranscriptLines> {
  if (session.transcriptArtifact) {
    const [lines, leftOut] = await Promise.all([
      finishedLines(session.transcriptArtifact),
      getLeftOutClips([session.id]),
    ]);
    return { ...withoutClips(lines, leftOut.get(session.id)), live: false, cursor: null };
  }
  const { segments, latestTranscribedAt } = await listTranscribedSegments(session.id);
  const lines = transcriptLines(segments, []);
  return { lines, origin: lines[0]?.timestamp, live: true, cursor: latestTranscribedAt };
}

export function withCharacters(
  lines: TranscriptLine[],
  cast: { userId: string; characterName: string }[],
): TranscriptLine[] {
  const characterByUserId = new Map(cast.map((member) => [member.userId, member.characterName]));
  return lines.map((line) => ({
    ...line,
    characterName: characterByUserId.get(line.userId) ?? null,
  }));
}

export function statsWithCharacters(
  lines: TranscriptLine[],
  cast: { userId: string; characterName: string }[],
): TranscriptStats {
  const characterByUserId = new Map(cast.map((member) => [member.userId, member.characterName]));
  const { turns, speakers } = transcriptLineStats(lines);
  return {
    turns,
    speakers: speakers.map((speaker) => ({
      ...speaker,
      characterName: characterByUserId.get(speaker.userId) ?? null,
    })),
  };
}
