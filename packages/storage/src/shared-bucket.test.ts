import { afterEach, describe, expect, it, vi } from "vitest";
import { sharedBucketName, warnAboutSharedBucket } from "./shared-bucket.ts";

afterEach(() => vi.restoreAllMocks());

describe("one bucket for audio and artifacts", () => {
  const shared = { S3_BUCKET_AUDIO: "libby-files", S3_BUCKET_ARTIFACT: " libby-files " };
  const apart = { S3_BUCKET_AUDIO: "libby-audio", S3_BUCKET_ARTIFACT: "libby-artifacts" };

  it("names the bucket only when both settings name it", () => {
    expect(sharedBucketName(shared)).toBe("libby-files");
    expect(sharedBucketName(apart)).toBeNull();
    // While the web app is built, neither is set.
    expect(sharedBucketName({})).toBeNull();
    expect(sharedBucketName({ S3_BUCKET_AUDIO: "", S3_BUCKET_ARTIFACT: "" })).toBeNull();
  });

  it("logs a warning and lets the service start", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warnAboutSharedBucket(apart);
    expect(warn).not.toHaveBeenCalled();
    warnAboutSharedBucket(shared);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[storage] S3_BUCKET_AUDIO and S3_BUCKET_ARTIFACT both name "libby-files". A rule that deletes old files there would delete transcripts too. Use two buckets, see docs/deployment.md.',
    );
  });
});
