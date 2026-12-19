import { describe, expect, it } from "vitest";
import {
  ASK_LIBBY_HARD_MAX_BYTES,
  ASK_LIBBY_MAX_BYTES,
  ASK_LIBBY_MAX_MESSAGE_BYTES,
  ASK_LIBBY_MAX_MESSAGES,
  ASK_LIBBY_TRIMMED_OUTPUT,
  askLibbyProposalIds,
  capAskLibbyConversation,
  mergeAskLibbyConversation,
  sanitizeAskLibbyMessages,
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

const tool = (state: string, type = "tool-readSession") => ({
  type,
  toolCallId: `call-${state}`,
  state,
  input: {},
  ...(state.startsWith("output") ? { output: "notes" } : {}),
});

describe("unfinished tool calls", () => {
  it("drops calls that never finished and keeps those that did", () => {
    const answer: AskLibbyMessage = {
      id: "a0",
      role: "assistant",
      parts: [
        { type: "text", text: "Checking." },
        tool("input-streaming"),
        tool("input-available"),
        tool("input-available", "dynamic-tool"),
        tool("output-available"),
        tool("output-error"),
      ],
    };
    const [, kept] = capAskLibbyConversation([message("q0", "user"), answer]);
    expect(kept!.parts.map((part) => (part as { state?: string }).state)).toEqual([
      undefined,
      "output-available",
      "output-error",
    ]);
  });

  it("drops an answer left with nothing but its unfinished call", () => {
    const answer: AskLibbyMessage = {
      id: "a0",
      role: "assistant",
      parts: [{ type: "step-start" }, tool("input-available")],
    };
    expect(
      sanitizeAskLibbyMessages([message("q0", "user"), answer, message("q1", "user")]),
    ).toEqual([message("q0", "user"), message("q1", "user")]);
  });
});

describe("Ask Libby's search tools in a saved conversation", () => {
  it("keeps finished searches and windows and the answer's session ids, dropping an unfinished one", () => {
    const answer: AskLibbyMessage = {
      id: "a0",
      role: "assistant",
      metadata: { sessions: { 1: "s1" } },
      parts: [
        {
          type: "tool-searchCampaign",
          toolCallId: "c1",
          state: "output-available",
          input: { query: "Venn" },
          output: '"venn": 1 transcript lines in 1 of 1 sessions.',
        },
        {
          type: "tool-readTranscriptWindow",
          toolCallId: "c2",
          state: "output-available",
          input: { session: "1", from: "0:09:00" },
          output: "Session 1: Night 1, from 0:09:00 to 0:19:00 of 1:00:00.",
        },
        {
          type: "tool-readTranscriptWindow",
          toolCallId: "c3",
          state: "input-available",
          input: { session: "1", from: "0:30:00" },
        },
        { type: "text", text: "Venn hired you (Session 1, 0:09:10)." },
      ],
    };
    const [, kept] = sanitizeAskLibbyMessages([message("q0", "user"), answer]);
    expect(kept!.metadata).toEqual({ sessions: { 1: "s1" } });
    expect(kept!.parts.map((part) => (part as { toolCallId?: string }).toolCallId)).toEqual([
      "c1",
      "c2",
      undefined,
    ]);
  });
});

describe("size limits", () => {
  it("cuts the biggest records Libby read from an answer over the message limit", () => {
    const transcript = "t".repeat(ASK_LIBBY_MAX_MESSAGE_BYTES);
    const answer: AskLibbyMessage = {
      id: "a0",
      role: "assistant",
      parts: [
        {
          type: "tool-readTranscript",
          toolCallId: "c1",
          state: "output-available",
          input: {},
          output: transcript,
        },
        {
          type: "tool-readSession",
          toolCallId: "c2",
          state: "output-available",
          input: {},
          output: "short notes",
        },
        { type: "text", text: "It was the wax seal." },
      ],
    };
    const [, kept] = capAskLibbyConversation([message("q0", "user"), answer]);
    const outputs = kept!.parts.map((part) => (part as { output?: unknown }).output);
    expect(outputs).toEqual([ASK_LIBBY_TRIMMED_OUTPUT, "short notes", undefined]);
  });

  it("drops a message still over the limit, and an answer without its question", () => {
    const huge = "x".repeat(ASK_LIBBY_MAX_MESSAGE_BYTES);
    expect(
      capAskLibbyConversation([message("q0", "user", huge), message("a0", "assistant")]),
    ).toEqual([]);
  });

  it("never keeps more than the hard limit, even in the newest exchange", () => {
    const big = "x".repeat(ASK_LIBBY_MAX_MESSAGE_BYTES - 1024);
    const answers = Array.from(
      { length: Math.ceil(ASK_LIBBY_HARD_MAX_BYTES / big.length) + 1 },
      (_, i) => message(`a${i}`, "assistant", big),
    );
    const kept = capAskLibbyConversation([message("q0", "user"), ...answers]);
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThanOrEqual(ASK_LIBBY_HARD_MAX_BYTES);
  });
});

const ids = (messages: AskLibbyMessage[]) => messages.map((m) => m.id);

describe("mergeAskLibbyConversation", () => {
  it("keeps the tab's messages when it has everything stored", () => {
    const stored = exchanges(1);
    const incoming = [...exchanges(1), message("q1", "user")];
    expect(mergeAskLibbyConversation(stored, incoming)).toEqual(incoming);
  });

  it("prefers the tab's copy of a message both have", () => {
    const merged = mergeAskLibbyConversation(
      [message("q0", "user", "old")],
      [message("q0", "user", "new")],
    );
    expect(merged).toEqual([message("q0", "user", "new")]);
  });

  it("puts stored messages the tab lacks after the stored message before them", () => {
    const stored = [...exchanges(1), message("q1", "user"), message("a1", "assistant")];
    const incoming = [...exchanges(1), message("q2", "user")];
    expect(ids(mergeAskLibbyConversation(stored, incoming))).toEqual([
      "q0",
      "a0",
      "q1",
      "a1",
      "q2",
    ]);
  });

  it("keeps a stopped answer with its question when a later question was saved first", () => {
    // The page reloaded mid-answer to q1, the reloaded page's q2 was saved,
    // then the stopped answer's save arrived.
    const stored = [...exchanges(1), message("q1", "user"), message("q2", "user")];
    const incoming = [...exchanges(1), message("q1", "user"), message("a1", "assistant")];
    expect(ids(mergeAskLibbyConversation(stored, incoming))).toEqual([
      "q0",
      "a0",
      "q1",
      "a1",
      "q2",
    ]);
    // And q2's own answer, sent by the page that never saw a1, follows q2.
    const next = mergeAskLibbyConversation(mergeAskLibbyConversation(stored, incoming), [
      ...exchanges(1),
      message("q1", "user"),
      message("q2", "user"),
      message("a2", "assistant"),
    ]);
    expect(ids(next)).toEqual(["q0", "a0", "q1", "a1", "q2", "a2"]);
  });

  it("keeps an answer only the store has after the answer before it", () => {
    const stored = [message("q0", "user"), message("a0", "assistant"), message("b0", "assistant")];
    const incoming = [
      message("q0", "user"),
      message("a0", "assistant", "new"),
      message("q1", "user"),
    ];
    expect(mergeAskLibbyConversation(stored, incoming)).toEqual([
      message("q0", "user"),
      message("a0", "assistant", "new"),
      message("b0", "assistant"),
      message("q1", "user"),
    ]);
  });

  it("never keeps a message twice when the tab has it under another question", () => {
    const stored = [message("q0", "user"), message("a0", "assistant")];
    const incoming = [message("q0", "user"), message("q1", "user"), message("a0", "assistant")];
    expect(ids(mergeAskLibbyConversation(stored, incoming))).toEqual(["q0", "q1", "a0"]);
  });

  it("puts a conversation the tab never saw first", () => {
    const stored = exchanges(1);
    expect(ids(mergeAskLibbyConversation(stored, [message("q9", "user")]))).toEqual([
      "q0",
      "a0",
      "q9",
    ]);
  });
});
