import { beforeEach, expect, it, vi } from "vitest";

// What a page that lost the answer to its upload is told.
const keep = vi.hoisted(() => ({
  whatBecameOf: vi.fn(),
}));
vi.mock("$lib/server/keep-upload", () => keep);
const { GET } = await import("./+server.ts");

const ask = async (user: string | null, search = "") => {
  try {
    const response = await GET({
      params: { id: "c1", uploadId: "u1" },
      locals: { user: user && { id: user } },
      url: new URL(`http://localhost/campaigns/c1/ingest/uploads/u1${search}`),
    } as never);
    return { status: response.status, body: await response.json() };
  } catch (thrown) {
    return { status: (thrown as { status: number }).status };
  }
};

beforeEach(() => vi.clearAllMocks());

it("tells people about their own upload only", async () => {
  keep.whatBecameOf.mockImplementation(async (...upload) => ({
    state: "saved",
    sessionId: upload.join("-"),
  }));
  expect(await ask("mae", "?kind=tracks")).toEqual({
    status: 200,
    body: { state: "saved", url: "/campaigns/c1/sessions/tracks-c1-mae-u1" },
  });
  expect(await ask("tobin")).toMatchObject({
    body: { url: "/campaigns/c1/sessions/room-c1-tobin-u1" },
  });
  expect(await ask(null)).toEqual({ status: 401 });
  expect(keep.whatBecameOf).toHaveBeenCalledTimes(2);
});

it("says so when it can't tell", async () => {
  vi.spyOn(console, "error").mockImplementationOnce(() => undefined);
  keep.whatBecameOf.mockRejectedValue(new Error("database down"));
  expect(await ask("mae")).toEqual({ status: 503 });
});
