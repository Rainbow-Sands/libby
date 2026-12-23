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
- `artifacts.ts` owns checksum verification and typed transcript/detailed-record
  loading.
- Keep storage independent of worker and web internals. Artifact types and
  transcript validation come from `@rainbot/db`.
