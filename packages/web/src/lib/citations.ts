import { transcriptHref } from "$lib/world";

// Ask Libby cites each claim as "(Session N, h:mm:ss)", or "(Session N)" when
// only the session is known, with several places joined by ";". The chat
// turns each into a link to that moment of the session's transcript. A range
// ("0:09:10–0:09:30") links to where it starts.
const TIME = String.raw`\d{1,3}:\d{2}(?::\d{2})?`;
const RANGE = String.raw`${TIME}(?:\s*[-–—]\s*${TIME})?`;
const PART = String.raw`Session\s+\d+(?:,\s*${RANGE})?`;
const CITATION = new RegExp(String.raw`\((${PART}(?:\s*;\s*${PART})*)\)`, "gi");
const PART_PARTS = new RegExp(
  String.raw`^Session\s+(\d+)(?:,\s*(${TIME})(?:\s*[-–—]\s*${TIME})?)?$`,
  "i",
);

function seconds(time: string): number {
  const parts = time.split(":").map(Number);
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
}

// Code blocks, inline code and links the answer already has: a citation in
// them stays as written, since a link there would show as raw markdown or
// nest one link inside another. An unclosed fence runs to the end, as it
// renders while an answer streams.
const PROTECTED = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`|!?\[[^\]]*\]\([^)]*\)/g;

// Markdown with every citation of a known session made a link. `sessions`
// maps a session's number to its id; a number it lacks stays plain text.
export function linkCitations(
  markdown: string,
  campaignId: string,
  sessions: Record<string, string>,
): string {
  let result = "";
  let last = 0;
  for (const match of markdown.matchAll(PROTECTED)) {
    result += linkPlain(markdown.slice(last, match.index), campaignId, sessions) + match[0];
    last = match.index + match[0].length;
  }
  return result + linkPlain(markdown.slice(last), campaignId, sessions);
}

function linkPlain(markdown: string, campaignId: string, sessions: Record<string, string>): string {
  return markdown.replace(CITATION, (whole, inner: string) => {
    let linked = false;
    const parts = inner.split(";").map((raw) => {
      const part = raw.trim();
      const match = PART_PARTS.exec(part);
      const sessionId = match ? sessions[match[1]] : undefined;
      if (!match || !sessionId) return part;
      linked = true;
      const href = transcriptHref(
        campaignId,
        encodeURIComponent(sessionId),
        match[2] ? seconds(match[2]) : null,
      );
      return `[${part}](${href})`;
    });
    return linked ? `(${parts.join("; ")})` : whole;
  });
}

// The session map the chat endpoint sends as each answer's metadata.
export function citationSessions(metadata: unknown): Record<string, string> {
  const sessions = (metadata as { sessions?: unknown } | null | undefined)?.sessions;
  if (!sessions || typeof sessions !== "object") return {};
  return Object.fromEntries(
    Object.entries(sessions).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}
