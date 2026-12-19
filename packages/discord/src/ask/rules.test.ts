import { describe, expect, it } from "vitest";
import {
  askTrigger,
  chainToConversation,
  pickCampaign,
  splitReply,
  stripBotMention,
  type RepliedMessage,
  type TriggerMessage,
} from "./rules.ts";

const BOT = "111111111111111111";
const ALICE = "222222222222222222";
const OTHER_BOT = "333333333333333333";

// One of Libby's Ask Libby answers, as the handler records them.
const ANSWER: RepliedMessage = { messageId: "900000000000000001", authorId: BOT };
// Her other messages, which are never recorded as answers.
const NOTICES: Record<string, RepliedMessage> = {
  reminder: { messageId: "900000000000000002", authorId: BOT },
  "recap link": { messageId: "900000000000000003", authorId: BOT },
  "failure notice": { messageId: "900000000000000004", authorId: BOT },
  "voice notice": { messageId: "900000000000000005", authorId: BOT },
  "/start announcement": { messageId: "900000000000000006", authorId: BOT },
  "refusal note": { messageId: "900000000000000007", authorId: BOT },
};

// Stands in for the answers recorded in the database.
function recorded(...ids: string[]) {
  const lookups: string[] = [];
  const isAskAnswer = async (messageId: string) => {
    lookups.push(messageId);
    return ids.includes(messageId);
  };
  return { isAskAnswer, lookups };
}
const answers = recorded(ANSWER.messageId).isAskAnswer;

function message(overrides: Partial<TriggerMessage>): TriggerMessage {
  return {
    authorId: ALICE,
    authorIsBot: false,
    content: "",
    repliedTo: null,
    ...overrides,
  };
}

const trigger = (overrides: Partial<TriggerMessage>) =>
  askTrigger(message(overrides), BOT, answers);

describe("askTrigger", () => {
  it("answers an explicit mention of the bot", async () => {
    expect(await trigger({ content: `<@${BOT}> who is Mira?` })).toBe("mention");
  });

  it("answers the legacy nickname mention form", async () => {
    expect(await trigger({ content: `hey <@!${BOT}>, what happened?` })).toBe("mention");
  });

  it("answers a reply to one of her Ask Libby answers", async () => {
    expect(await trigger({ content: "and then?", repliedTo: ANSWER })).toBe("reply");
  });

  it.each(Object.entries(NOTICES))("ignores a reply to her %s", async (_kind, notice) => {
    for (const content of ["can't make it", "thanks!", "what happened?"]) {
      expect(await trigger({ content, repliedTo: notice })).toBe(null);
    }
  });

  it("answers a mention in a reply to one of her other messages", async () => {
    expect(
      await trigger({ content: `<@${BOT}> what happened?`, repliedTo: NOTICES["recap link"]! }),
    ).toBe("mention");
  });

  it("prefers the mention without looking the reply up", async () => {
    const { isAskAnswer, lookups } = recorded(ANSWER.messageId);
    expect(
      await askTrigger(
        message({ content: `<@${BOT}> and then?`, repliedTo: ANSWER }),
        BOT,
        isAskAnswer,
      ),
    ).toBe("mention");
    expect(lookups).toEqual([]);
  });

  it("looks up only replies to her", async () => {
    const { isAskAnswer, lookups } = recorded(ANSWER.messageId);
    const toSomeoneElse = { messageId: ANSWER.messageId, authorId: OTHER_BOT };
    expect(
      await askTrigger(message({ content: "agreed", repliedTo: toSomeoneElse }), BOT, isAskAnswer),
    ).toBe(null);
    expect(await askTrigger(message({ content: "hello" }), BOT, isAskAnswer)).toBe(null);
    expect(lookups).toEqual([]);
  });

  it("ignores ordinary messages, including ones that say her name", async () => {
    expect(await trigger({ content: "Libby, what happened last week?" })).toBe(null);
    expect(await trigger({ content: "@Libby what happened?" })).toBe(null);
  });

  it("ignores @everyone, @here and role mentions", async () => {
    expect(await trigger({ content: "@everyone session tonight" })).toBe(null);
    expect(await trigger({ content: "@here who's in?" })).toBe(null);
    expect(await trigger({ content: `<@&${BOT}> role ping` })).toBe(null);
  });

  it("ignores mentions of other users", async () => {
    expect(await trigger({ content: `<@${OTHER_BOT}> hi` })).toBe(null);
  });

  it("ignores other bots, even when they mention or reply to her", async () => {
    const fromBot = { authorId: OTHER_BOT, authorIsBot: true };
    expect(await trigger({ ...fromBot, content: `<@${BOT}> hi` })).toBe(null);
    expect(await trigger({ ...fromBot, repliedTo: ANSWER })).toBe(null);
  });

  it("ignores its own messages", async () => {
    expect(await trigger({ authorId: BOT, content: `<@${BOT}>`, repliedTo: ANSWER })).toBe(null);
  });
});

describe("stripBotMention", () => {
  it("removes the mention and tidies the spacing", () => {
    expect(stripBotMention(`<@${BOT}>  who is <@!${BOT}> Mira?`, BOT)).toBe("who is Mira?");
  });
});

describe("chainToConversation", () => {
  it("names people, makes the bot the assistant and merges split answers", () => {
    expect(
      chainToConversation(
        [
          { authorId: ALICE, authorName: "Alice", text: "Who is Mira?" },
          { authorId: BOT, authorName: "Libby", text: "Part one." },
          { authorId: BOT, authorName: "Libby", text: "Part two." },
          { authorId: OTHER_BOT, authorName: "Bob", text: "Where is she now?" },
        ],
        BOT,
      ),
    ).toEqual([
      { role: "user", content: "Alice: Who is Mira?" },
      { role: "assistant", content: "Part one.\n\nPart two." },
      { role: "user", content: "Bob: Where is she now?" },
    ]);
  });

  it("drops a leading answer whose question is out of reach, and empty messages", () => {
    expect(
      chainToConversation(
        [
          { authorId: BOT, authorName: "Libby", text: "Session reminder!" },
          { authorId: ALICE, authorName: "Alice", text: "" },
          { authorId: ALICE, authorName: "Alice", text: "What's the plan?" },
        ],
        BOT,
      ),
    ).toEqual([{ role: "user", content: "Alice: What's the plan?" }]);
  });
});

function campaign(id: string, reminderChannelId: string | null, canAccess = true) {
  return {
    id,
    name: id,
    reminderChannelId,
    canAccess,
  };
}

describe("pickCampaign", () => {
  it("finds nothing in a server with no linked campaign", () => {
    expect(pickCampaign([], ["c1"])).toEqual({ kind: "none" });
  });

  it("uses the only campaign, even for someone outside it", () => {
    const only = campaign("a", null, false);
    expect(pickCampaign([only], ["c1"])).toEqual({ kind: "campaign", campaign: only });
  });

  it("prefers the campaign whose reminders post in this channel or the thread's parent", () => {
    const a = campaign("a", "c1");
    const b = campaign("b", "c2");
    expect(pickCampaign([a, b], ["c2"])).toEqual({ kind: "campaign", campaign: b });
    expect(pickCampaign([a, b], ["thread", "c1"])).toEqual({ kind: "campaign", campaign: a });
  });

  it("falls back to the only campaign the asker belongs to", () => {
    const a = campaign("a", "c1", false);
    const b = campaign("b", null, true);
    expect(pickCampaign([a, b], ["elsewhere"])).toEqual({ kind: "campaign", campaign: b });
  });

  it("gives up when it can't tell", () => {
    const a = campaign("a", null);
    const b = campaign("b", null);
    expect(pickCampaign([a, b], ["elsewhere"])).toEqual({ kind: "ambiguous", campaigns: [a, b] });
  });
});

describe("splitReply", () => {
  it("keeps a short answer whole", () => {
    expect(splitReply("Hello there.")).toEqual(["Hello there."]);
  });

  it("splits at paragraph breaks within the limit", () => {
    const paragraph = "word ".repeat(60).trim();
    const parts = splitReply(Array.from({ length: 10 }, () => paragraph).join("\n\n"), 700);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(700);
      expect(part.startsWith("word")).toBe(true);
      expect(part.endsWith("word") || part.includes("that's all that fits")).toBe(true);
    }
  });

  it("closes and reopens a code block split across messages", () => {
    const code = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");
    const parts = splitReply(`Here:\n\`\`\`txt\n${code}\n\`\`\``, 300);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(300);
      expect((part.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(parts[1]?.startsWith("```txt\n")).toBe(true);
  });

  it("cuts a very long answer short with a note", () => {
    const parts = splitReply("word ".repeat(5000));
    expect(parts).toHaveLength(4);
    expect(parts.every((part) => part.length <= 2000)).toBe(true);
    expect(parts[3]).toContain("Find me in Ask Libby on the web");
  });
});
