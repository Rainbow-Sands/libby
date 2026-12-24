export function audioBucketName(source: NodeJS.ProcessEnv = process.env): string | null {
  return source.S3_BUCKET_AUDIO?.trim() || null;
}

// The bucket's name when the audio and the artifacts share one, else null.
// Libby works that way, so no service refuses to start over it: that would
// stop recordings. But a rule that deletes old audio there would delete the
// transcripts too, so /admin/failures and each service's log warn about it.
// Both buckets always have the same endpoint, so one name is one bucket.
export function sharedBucketName(source: NodeJS.ProcessEnv = process.env): string | null {
  const audio = audioBucketName(source);
  return audio && audio === source.S3_BUCKET_ARTIFACT?.trim() ? audio : null;
}

// Logs the warning, for a service to call when it starts.
export function warnAboutSharedBucket(source: NodeJS.ProcessEnv = process.env): void {
  const bucket = sharedBucketName(source);
  if (bucket === null) return;
  console.warn(
    `[storage] S3_BUCKET_AUDIO and S3_BUCKET_ARTIFACT both name "${bucket}". A rule that deletes old files there would delete transcripts too. Use two buckets, see docs/deployment.md.`,
  );
}
