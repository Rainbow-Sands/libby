import { beforeEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getCampaignDmState: vi.fn(),
  getGuildChatCampaigns: vi.fn(),
  isAskAnswer: vi.fn(async (id: string) => id === "answer"),
  recordAskAnswers: vi.fn(),
}));
vi.mock("@rainbot/db", () => db);
const chat = vi.hoisted(() => ({ answerCampaignQuestion: vi.fn() }));
vi.mock("@rainbot/worker/chat", () => chat);
vi.mock("../env.ts", () => ({ WEB_URL: "https://libby.example" }));

const { handleAskMessage } = await import("./handler.ts");

function message(content: string, repliedToId?: string, bot = false) {
  return {
    client: { user: { id: "libby" } },
    inGuild: () => true,
    author: { id: "user-1", bot },
    content,
    reference: repliedToId ? { messageId: repliedToId } : null,
    mentions: { repliedUser: repliedToId ? { id: "libby" } : null },
    channel: { isSendable: () => true },
    reply: vi.fn(async (_: unknown) => ({ id: "sent" })),
  };
}
beforeEach(() => void vi.clearAllMocks());

it.each([
  ["a mention", "<@libby> who is Mara?", undefined],
  // Without the intent, Discord leaves out what it says.
  ["a reply to an answer", "", "answer"],
])("says that it can't answer now while Ask Libby is off, to %s", async (_, content, replied) => {
  const asked = message(content, replied);
  await handleAskMessage(asked as never, { closed: true });
  expect(asked.reply).toHaveBeenCalledExactlyOnceWith({
    content:
      "My reference desk is closed right now, so I can't look that up. I can still record your sessions, and every page is on the shelf at https://libby.example.",
    allowedMentions: { parse: [], repliedUser: true },
  });
  expect(chat.answerCampaignQuestion).not.toHaveBeenCalled();
  expect(db.getGuildChatCampaigns).not.toHaveBeenCalled();
});

it.each([
  ["other messages", message("good game everyone")],
  ["replies to something else of hers", message("can't make it", "reminder")],
  ["bots", message("<@libby>", undefined, true)],
])("stays silent for %s", async (_, other) => {
  await handleAskMessage(other as never, { closed: true });
  expect(other.reply).not.toHaveBeenCalled();
});
