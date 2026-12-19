import { describe, expect, it } from "vitest";
import {
  ASK_LIBBY_MAX_BYTES,
  ASK_LIBBY_MAX_MESSAGES,
  askLibbyProposalIds,
  capAskLibbyConversation,
  withAskLibbyProposalStatuses,
  type AskLibbyMessage,
} from "./ask-libby-conversations.ts";

function message(id: string, role: "user" | "assistant", text = id): AskLibbyMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

function exchanges(count: number): AskLibbyMessage[] {
  return Array.from({ length: count }, (_, i) => [
    message(`q${i}`, "user"),
    message(`a${i}`, "assistant"),
  ]).flat();
}

describe("capAskLibbyConversation", () => {
  it("keeps a short conversation as it is", () => {
    const messages = exchanges(3);
    expect(capAskLibbyConversation(messages)).toEqual(messages);
  });

  it("keeps only the newest messages", () => {
    const kept = capAskLibbyConversation(exchanges(ASK_LIBBY_MAX_MESSAGES));
    expect(kept).toHaveLength(ASK_LIBBY_MAX_MESSAGES);
    expect(kept[0]!.id).toBe(`q${ASK_LIBBY_MAX_MESSAGES / 2}`);
    expect(kept.at(-1)!.id).toBe(`a${ASK_LIBBY_MAX_MESSAGES - 1}`);
  });

  it("never starts on an answer whose question was dropped", () => {
    const messages = [message("a0", "assistant"), ...exchanges(2)];
    expect(capAskLibbyConversation(messages)[0]!.id).toBe("q0");
  });

  it("drops the oldest exchanges past the byte cap", () => {
    const big = "x".repeat(ASK_LIBBY_MAX_BYTES / 2);
    const messages = [
      message("q0", "user"),
      message("a0", "assistant", big),
      message("q1", "user"),
      message("a1", "assistant", big),
      message("q2", "user"),
      message("a2", "assistant"),
    ];
    expect(capAskLibbyConversation(messages).map((m) => m.id)).toEqual(["q1", "a1", "q2", "a2"]);
  });

  it("keeps the newest exchange even when it alone is over the byte cap", () => {
    const huge = "x".repeat(ASK_LIBBY_MAX_BYTES * 2);
    const messages = [...exchanges(1), message("q1", "user"), message("a1", "assistant", huge)];
    expect(capAskLibbyConversation(messages).map((m) => m.id)).toEqual(["q1", "a1"]);
  });

  it("drops an answer that failed before saying anything", () => {
    const messages = [
      message("q0", "user"),
      { id: "a0", role: "assistant" as const, parts: [{ type: "step-start" }] },
      message("q1", "user"),
    ];
    expect(capAskLibbyConversation(messages).map((m) => m.id)).toEqual(["q0", "q1"]);
  });

  it("drops anything that is not a user or assistant message", () => {
    const messages = [
      { id: "s", role: "system", parts: [] },
      { role: "user", parts: [] },
      "nonsense",
      null,
      ...exchanges(1),
    ];
    expect(capAskLibbyConversation(messages).map((m) => m.id)).toEqual(["q0", "a0"]);
  });
});

function card(proposalId: string | null, state = "output-available") {
  return { type: "tool-proposeChanges", toolCallId: "call", state, output: { proposalId } };
}

describe("askLibbyProposalIds", () => {
  it("lists each held proposal a conversation's cards show, once", () => {
    const messages: AskLibbyMessage[] = [
      message("q0", "user"),
      {
        id: "a0",
        role: "assistant",
        parts: [
          card("p1"),
          card(null),
          card("p2", "input-available"),
          { type: "text", text: "p3" },
        ],
      },
      { id: "a1", role: "assistant", parts: [card("p1"), card("p4")] },
    ];
    expect(askLibbyProposalIds(messages)).toEqual(["p1", "p4"]);
  });
});

describe("withAskLibbyProposalStatuses", () => {
  it("adds where each proposal stands to its card, leaving the rest alone", () => {
    const question = message("q0", "user");
    const answer: AskLibbyMessage = {
      id: "a0",
      role: "assistant",
      parts: [{ type: "text", text: "Here" }, card("p1"), card("p2"), card(null)],
    };
    const untouched: AskLibbyMessage = { id: "a1", role: "assistant", parts: [card("p3")] };
    const messages = [question, answer, untouched];
    const result = withAskLibbyProposalStatuses(messages, {
      p1: { state: "applied", editId: "e1", undone: false },
      p2: { state: "closed" },
    });

    expect(result[0]).toBe(question);
    expect(result[2]).toBe(untouched);
    expect(result[1]!.parts).toEqual([
      { type: "text", text: "Here" },
      {
        ...card("p1"),
        output: { proposalId: "p1", status: { state: "applied", editId: "e1", undone: false } },
      },
      { ...card("p2"), output: { proposalId: "p2", status: { state: "closed" } } },
      card(null),
    ]);
    // The stored conversation is not changed.
    expect(answer.parts[1]).toEqual(card("p1"));
  });

  it("passes through anything that is not a message", () => {
    expect(withAskLibbyProposalStatuses(["nonsense", null], {})).toEqual(["nonsense", null]);
  });
});
