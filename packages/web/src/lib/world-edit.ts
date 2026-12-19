// A proposal as the chat shows it: the preview plus the play order of every
// session it mentions, since the card names sessions by number.
import type { ProposedWorldEdit } from "@rainbot/worker/chat";

export type { ProposedWorldEdit };

type PageCounts = Pick<ProposedWorldEdit["spelling"][number], "pages" | "summaries" | "facts">;

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

// What a spelling fix changes on pages, naming only the places it changes;
// a page whose holder or a description changed has "other details".
export function spellingPageCounts(fix: PageCounts): string {
  const parts = [
    fix.summaries ? plural(fix.summaries, "summary", "summaries") : null,
    fix.facts ? plural(fix.facts, "fact") : null,
  ].filter((part) => part !== null);
  return `${parts.join(" and ") || "Other details"} on ${plural(fix.pages, "page")}`;
}

// Where a proposal card restored from a saved conversation stands now.
export type { AskLibbyProposalStatus as ProposalStatus } from "@rainbot/db";
