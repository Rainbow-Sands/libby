# @rainbot/storage — AGENTS.md

Shared S3-compatible object storage and durable artifact loading. See the root
`AGENTS.md` for workspace-wide conventions.

- `object-storage.ts` owns the generic S3 client, configuration, and object-key
  helpers. World page avatars live in the artifact bucket under
  `campaigns/<id>/world/<page>/avatars/<sha256>.<ext>`, so an upload never
  replaces an existing object. Its client gives up on a connection after 10s and
  on a request that moves no bytes for 2 minutes (`STORAGE_TIMEOUTS`); there is no
  limit on how long an upload or download may take while it keeps moving. A
  large upload that storage finished too late to answer is checked for by size
  and counts as uploaded.
- `unavailable.ts` (`isStorageUnavailable`) tells a request that failed because
  storage can't be reached or can't answer now (no connection, a timeout, 429,
  a 5xx) from an answer about the request itself (a missing object or bucket,
  refused credentials) and from trouble with this machine's disk.
  `ObjectStorage.isAnswering` asks whether storage gives content, or takes it,
  by reading or writing 64 KB of random bytes (`libby-storage-check`): an
  answer about the request, such as refused credentials, counts too. A name, an
  empty object or a few bytes would not do: SeaweedFS answers for those without
  its volume server, or with a full disk. The worker's `storage-outage.ts` uses
  both.
- `shared-bucket.ts` says whether audio and artifacts share one bucket, which each
  service logs at startup and `/admin/failures` warns about. It never stops a
  service: that would stop recordings. Keep all audio, and only audio, under the
  top-level `sessions/` prefix, and everything else under `campaigns/`: the
  warning tells admins that a rule for `sessions/` deletes only audio.
- `ObjectStorage.findMissing` says which of a session's audio keys aren't in the
  bucket, by listing the session's prefix (`audioObjectPrefix`). It throws when
  storage can't say, also when the bucket itself doesn't exist: that is never an
  answer that audio is gone.
- `artifacts.ts` owns checksum verification and typed transcript/detailed-record
  loading.
- Keep storage independent of worker and web internals. Artifact types and
  transcript validation come from `@rainbot/db`.
