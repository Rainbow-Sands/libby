import { describe, expect, it } from "vitest";
import { UPLOAD_TOO_LARGE, uploadOutcome } from "./upload-result.ts";

describe("uploadOutcome", () => {
  it("follows the action's redirect to the campaign", () => {
    expect(
      uploadOutcome(200, { type: "redirect", status: 303, location: "/campaigns/c1" }),
    ).toEqual({ kind: "redirect", location: "/campaigns/c1" });
  });

  it("hands on a session saved without some of the files", () => {
    const saved = { url: "/campaigns/c1/sessions/s1", unused: ["2.ogg is empty."] };
    expect(uploadOutcome(200, { type: "success", status: 200, data: { saved } })).toEqual({
      kind: "saved",
      saved,
    });
  });

  it("shows the message the action failed with", () => {
    expect(
      uploadOutcome(400, {
        type: "failure",
        status: 400,
        data: { message: "Choose a speaker for every recording." },
      }),
    ).toEqual({ kind: "error", message: "Choose a speaker for every recording." });
  });

  it("shows a thrown error's message", () => {
    expect(
      uploadOutcome(403, {
        type: "error",
        status: 403,
        error: { message: "You are not a member of this campaign." },
      }),
    ).toEqual({ kind: "error", message: "You are not a member of this campaign." });
  });

  it("says in Libby's words when the upload is over the size limit", () => {
    // SvelteKit's own BODY_SIZE_LIMIT message names byte counts.
    expect(
      uploadOutcome(413, {
        type: "error",
        status: 413,
        error: { message: "Content-length of 11000000000 exceeds limit of 10737418240 bytes." },
      }),
    ).toEqual({ kind: "error", message: UPLOAD_TOO_LARGE });
    expect(uploadOutcome(413, null)).toEqual({ kind: "error", message: UPLOAD_TOO_LARGE });
  });

  it("hands on an upload whose session follows", () => {
    const data = { pending: { unused: [] } };
    expect(uploadOutcome(200, { type: "success", status: 200, data })).toEqual({
      kind: "pending",
      unused: [],
    });
  });

  it.each([
    ["a proxy's page", 502, null],
    [
      "an error the action didn't expect",
      500,
      { type: "error" as const, status: 500, error: { message: "Internal Error" } },
    ],
    ["a failure without words", 400, { type: "failure" as const, status: 400 }],
  ])("has to ask what became of it after %s", (_what, status, result) => {
    expect(uploadOutcome(status, result)).toEqual({ kind: "lost" });
  });
});
