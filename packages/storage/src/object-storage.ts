import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { addAbortSignal, Transform, type Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { SessionArtifactKind, StorageOperation } from "@rainbot/db";
import { isStorageUnavailable } from "./unavailable.ts";

export interface ObjectStorageConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
  };
  forcePathStyle: boolean;
  // Overrides for tests.
  timeouts?: StorageTimeouts;
}

export interface StorageTimeouts {
  // How long opening a connection may take.
  connectMs: number;
  // How long a request may go without sending or receiving a byte.
  idleMs: number;
}

// Storage that accepts a request and never answers would otherwise hold it
// forever. There is no limit on a request's whole length: a big upload on a
// slow link is fine for as long as it keeps moving. Uploads are sent in parts
// already read into memory, so a browser that sends its file slowly leaves no
// request idle. The SDK tries a timed-out request three times in all.
// Two minutes, because the kernel may hold a few MB of each part: on a slow
// link the request looks idle here while that is still being sent.
// The SDK's idle timer starts 3s into a request and is dropped when a response
// starts before that, so ObjectStorage watches the bodies of downloads itself.
export const STORAGE_TIMEOUTS: StorageTimeouts = { connectMs: 10_000, idleMs: 120_000 };

// The object isAnswering reads and writes in a bucket. Some storage servers keep
// names apart from contents, and go on answering for an empty object, or for a
// name alone, while they can't get to any content. A full disk may still take a
// few bytes, so it is about as large as a clip, and random: some servers compress.
const CHECK_KEY = "libby-storage-check";
const CHECK_BODY = randomBytes(64 * 1024);
const CHECK_TIMEOUT_MS = 20_000;

export interface UploadedArtifactObject {
  bucket: string;
  objectKey: string;
  byteSize: number;
  contentType: string;
  formatVersion: number;
  sha256: string;
}

let audioStorage: ObjectStorage | null = null;
let artifactStorage: ObjectStorage | null = null;

function required(source: NodeJS.ProcessEnv, name: string): string {
  const value = source[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function loadStorageConfig(source: NodeJS.ProcessEnv, bucketVariable: string): ObjectStorageConfig {
  const endpoint = source.S3_ENDPOINT?.trim();
  const accessKeyId = source.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = source.S3_SECRET_ACCESS_KEY?.trim();
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) {
    throw new Error(
      "S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must either both be set or both be omitted",
    );
  }
  return {
    ...(endpoint ? { endpoint } : {}),
    region: required(source, "S3_REGION"),
    bucket: required(source, bucketVariable),
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey } } : {}),
    forcePathStyle: source.S3_FORCE_PATH_STYLE === "true",
  };
}

export function loadAudioStorageConfig(source: NodeJS.ProcessEnv): ObjectStorageConfig {
  return loadStorageConfig(source, "S3_BUCKET_AUDIO");
}

export function loadArtifactStorageConfig(source: NodeJS.ProcessEnv): ObjectStorageConfig {
  return loadStorageConfig(source, "S3_BUCKET_ARTIFACT");
}

export function getAudioStorage(): ObjectStorage {
  audioStorage ??= new ObjectStorage(loadAudioStorageConfig(process.env));
  return audioStorage;
}

export function getArtifactStorage(): ObjectStorage {
  artifactStorage ??= new ObjectStorage(loadArtifactStorageConfig(process.env));
  return artifactStorage;
}

export function audioObjectKey(sessionId: string, segmentId: string, filename: string): string {
  const extension = path.extname(filename).toLowerCase() || ".ogg";
  return `sessions/${encodeURIComponent(sessionId)}/activations/${encodeURIComponent(segmentId)}${extension}`;
}

// Where all of a session's audio is.
export function audioObjectPrefix(sessionId: string): string {
  return `sessions/${encodeURIComponent(sessionId)}/`;
}

// The whole recording of a room session, before it is cut into turns.
export function recordingObjectKey(sessionId: string, filename: string): string {
  const extension = path.extname(filename).toLowerCase() || ".audio";
  return `sessions/${encodeURIComponent(sessionId)}/recording${extension}`;
}

export function artifactObjectKey(
  campaignId: string,
  sessionId: string,
  runId: string,
  kind: SessionArtifactKind,
  contentHash: string,
): string {
  const directory = kind.replaceAll("_", "-");
  const extension = kind === "detailed_record" ? "md" : "json";
  return [
    "campaigns",
    encodeURIComponent(campaignId),
    "sessions",
    encodeURIComponent(sessionId),
    "runs",
    encodeURIComponent(runId),
    directory,
    `${contentHash}.${extension}`,
  ].join("/");
}

export function artifactContentHash(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

// Keyed by content hash, so an upload never replaces an earlier avatar.
export function avatarObjectKey(
  campaignId: string,
  pageId: string,
  sha256: string,
  extension: string,
): string {
  return [
    "campaigns",
    encodeURIComponent(campaignId),
    "world",
    encodeURIComponent(pageId),
    "avatars",
    `${sha256}.${extension}`,
  ].join("/");
}

// A room recording's speaker sample, kept for the Who's who page after the
// audio bucket has let the clip go.
export function speakerSampleObjectKey(
  campaignId: string,
  sessionId: string,
  segmentId: string,
): string {
  return [
    "campaigns",
    encodeURIComponent(campaignId),
    "sessions",
    encodeURIComponent(sessionId),
    "speakers",
    `${encodeURIComponent(segmentId)}.ogg`,
  ].join("/");
}

export function bytesContentHash(body: Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

export class ObjectStorage {
  readonly #bucket: string;
  readonly #client: S3Client;
  readonly #idleMs: number;

  constructor(config: ObjectStorageConfig) {
    this.#bucket = config.bucket;
    const { connectMs, idleMs } = config.timeouts ?? STORAGE_TIMEOUTS;
    this.#idleMs = idleMs;
    this.#client = new S3Client({
      region: config.region,
      endpoint: config.endpoint,
      forcePathStyle: config.forcePathStyle,
      credentials: config.credentials,
      requestHandler: { connectionTimeout: connectMs, socketTimeout: idleMs },
    });
  }

  get bucket(): string {
    return this.#bucket;
  }

  // Whether storage gives content, or takes it: any answer about the request
  // counts too, such as refused credentials. Never rejects.
  async isAnswering(operation: StorageOperation, bucket = this.#bucket): Promise<boolean> {
    const abortSignal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
    const check = { Bucket: bucket, Key: CHECK_KEY };
    const write = () =>
      this.#client.send(new PutObjectCommand({ ...check, Body: CHECK_BODY }), { abortSignal });
    const read = async (object: { Bucket: string; Key: string; Range?: string }) => {
      const { Body } = await this.#client.send(new GetObjectCommand(object), { abortSignal });
      if (Body) await buffer(addAbortSignal(abortSignal, Body as Readable));
    };
    try {
      if (operation === "write") {
        await write();
        return true;
      }
      try {
        await read(check);
      } catch (error) {
        const { $metadata } = error as { $metadata?: { httpStatusCode?: number } };
        const missing = $metadata?.httpStatusCode === 404;
        if (!missing && !isStorageUnavailable(error)) return true;
        // Never written yet, deleted by a rule for old objects, or a bad file
        // itself: what storage does with a new one tells.
        try {
          await write();
          await read(check);
        } catch (writeError) {
          // A full disk takes no new one, but may still give what it has.
          if (!missing || !isStorageUnavailable(writeError)) throw writeError;
          const list = new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 20 });
          const stored = (
            await this.#client.send(list, { abortSignal }).catch(() => null)
          )?.Contents?.find(({ Key, Size }) => Key && Key !== CHECK_KEY && Size);
          if (!stored) throw writeError;
          await read({ Bucket: bucket, Key: stored.Key!, Range: "bytes=0-1023" });
        }
      }
      return true;
    } catch (error) {
      return !abortSignal.aborted && !isStorageUnavailable(error);
    }
  }

  // Whether a download failed because storage has no such object. A bucket that
  // is missing or refuses, or storage that is down, says nothing about it. Some
  // servers (SeaweedFS) call the object missing when the bucket is, so that is
  // asked too: `bucket` is the one the download was from.
  async isMissing(
    downloadError: unknown,
    bucket = this.#bucket,
    abortSignal?: AbortSignal,
  ): Promise<boolean> {
    if (!(downloadError instanceof Error) || downloadError.name !== "NoSuchKey") return false;
    return this.#client.send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal }).then(
      () => true,
      () => false,
    );
  }

  // Which of these objects, all under `prefix`, storage doesn't have. One request
  // per 1000 objects there. Throws when storage can't say: a missing bucket,
  // which some servers list as empty (see isMissing), or no answer in time.
  async findMissing(prefix: string, objectKeys: string[], timeoutMs: number): Promise<string[]> {
    const abortSignal = AbortSignal.timeout(timeoutMs);
    const missing = new Set(objectKeys);
    let token: string | undefined;
    do {
      const page = await this.#client.send(
        new ListObjectsV2Command({
          Bucket: this.#bucket,
          Prefix: prefix,
          ...(token ? { ContinuationToken: token } : {}),
        }),
        { abortSignal },
      );
      for (const { Key } of page.Contents ?? []) if (Key) missing.delete(Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token && missing.size > 0);
    if (missing.size > 0) {
      await this.#client.send(new HeadBucketCommand({ Bucket: this.#bucket }), { abortSignal });
    }
    return [...missing];
  }

  // Whether storage says for sure that it has no such object: the bucket is there
  // and the object isn't. Throws when that can't be told.
  async isGone(objectKey: string): Promise<boolean> {
    try {
      await this.#client.send(new HeadObjectCommand({ Bucket: this.#bucket, Key: objectKey }));
      return false;
    } catch (error) {
      const { $metadata } = error as { $metadata?: { httpStatusCode?: number } };
      if ($metadata?.httpStatusCode !== 404) throw error;
    }
    await this.#client.send(new HeadBucketCommand({ Bucket: this.#bucket }));
    return true;
  }

  // When an object was stored in this bucket. Throws when it isn't there.
  async modifiedAt(objectKey: string): Promise<Date> {
    const { LastModified } = await this.#client.send(
      new HeadObjectCommand({ Bucket: this.#bucket, Key: objectKey }),
    );
    return LastModified ?? new Date();
  }

  // Creates the bucket unless it already exists. For local development
  // (`pnpm dev:setup`); production buckets are made by whoever runs the store.
  async ensureBucket(): Promise<"created" | "exists"> {
    try {
      await this.#client.send(new HeadBucketCommand({ Bucket: this.#bucket }));
      return "exists";
    } catch (error) {
      if (
        (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404
      ) {
        throw error;
      }
    }
    try {
      await this.#client.send(new CreateBucketCommand({ Bucket: this.#bucket }));
      return "created";
    } catch (error) {
      // Another setup run made it between the two calls.
      const name = (error as { name?: string }).name;
      if (name === "BucketAlreadyOwnedByYou" || name === "BucketAlreadyExists") return "exists";
      throw error;
    }
  }

  async #upload(params: Omit<PutObjectCommandInput, "Bucket"> & { Key: string }): Promise<void> {
    const upload = new Upload({
      client: this.#client,
      params: { ...params, Bucket: this.#bucket },
    });
    let sent = 0;
    upload.on("httpUploadProgress", ({ loaded }) => {
      sent = loaded ?? sent;
    });
    try {
      await upload.done();
    } catch (error) {
      // Storage may take longer than the idle limit to put a big upload's
      // parts together. It finished all the same, and the SDK's next try is
      // told that the upload is gone.
      if ((error as { name?: string }).name !== "NoSuchUpload") throw error;
      if (!(await this.#isStored(params.Key, sent))) throw error;
    }
  }

  async #isStored(objectKey: string, byteSize: number): Promise<boolean> {
    try {
      const object = await this.#client.send(
        new HeadObjectCommand({ Bucket: this.#bucket, Key: objectKey }),
      );
      return object.ContentLength === byteSize;
    } catch {
      return false;
    }
  }

  // An object's body, which fails once no byte has come for the idle limit.
  async #download(objectKey: string, bucket: string, abortSignal?: AbortSignal): Promise<Readable> {
    const response = await this.#client.send(
      new GetObjectCommand({ Bucket: bucket, Key: objectKey }),
      { abortSignal },
    );
    if (!response.Body) throw new Error(`Object has no body: ${objectKey}`);
    const body = response.Body as Readable;
    if (abortSignal) addAbortSignal(abortSignal, body);
    const stalled = () =>
      body.destroy(
        Object.assign(new Error(`Download of ${objectKey} stalled for ${this.#idleMs}ms`), {
          name: "TimeoutError",
        }),
      );
    // Only waiting for storage counts, not a reader that takes its time.
    const timer = setTimeout(() => {
      if (watched.writableNeedDrain || body.readableEnded) timer.refresh();
      else stalled();
    }, this.#idleMs);
    const watched = new Transform({
      transform(chunk, _encoding, callback) {
        timer.refresh();
        callback(null, chunk);
      },
    });
    watched.on("drain", () => timer.refresh());
    // A failure reaches the reader through `watched`.
    void pipeline(body, watched)
      .catch(() => undefined)
      .finally(() => clearTimeout(timer));
    return watched;
  }

  async uploadFile(objectKey: string, filePath: string, contentType: string): Promise<void> {
    const file = await stat(filePath);
    await this.#upload({
      Key: objectKey,
      Body: createReadStream(filePath),
      ContentLength: file.size,
      ContentType: contentType,
    });
  }

  // For uploads of unknown length, such as a request body on its way in.
  async uploadStream(objectKey: string, body: Readable, contentType: string): Promise<void> {
    await this.#upload({ Key: objectKey, Body: body, ContentType: contentType });
  }

  async downloadFile(objectKey: string, destination: string): Promise<void> {
    await mkdir(path.dirname(destination), { recursive: true });
    await pipeline(await this.#download(objectKey, this.#bucket), createWriteStream(destination));
  }

  async uploadArtifact(
    objectKey: string,
    body: string,
    contentType: string,
    formatVersion = 1,
  ): Promise<UploadedArtifactObject> {
    const bytes = Buffer.from(body, "utf8");
    await this.#upload({
      Key: objectKey,
      Body: bytes,
      ContentLength: bytes.byteLength,
      ContentType: contentType,
    });
    return {
      bucket: this.#bucket,
      objectKey,
      byteSize: bytes.byteLength,
      contentType,
      formatVersion,
      sha256: artifactContentHash(body),
    };
  }

  async uploadBytes(objectKey: string, body: Uint8Array, contentType: string): Promise<void> {
    await this.#upload({
      Key: objectKey,
      Body: body,
      ContentLength: body.byteLength,
      ContentType: contentType,
    });
  }

  async downloadBytes(objectKey: string, bucket = this.#bucket): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await buffer(await this.#download(objectKey, bucket)));
  }

  // Removes objects in batches of up to 1,000 (the S3 limit per request).
  // Keys that do not exist count as removed. Returns the keys S3 refused.
  async deleteObjects(objectKeys: readonly string[], bucket = this.#bucket): Promise<string[]> {
    const refused: string[] = [];
    for (let start = 0; start < objectKeys.length; start += 1000) {
      const batch = objectKeys.slice(start, start + 1000);
      const response = await this.#client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      for (const failure of response.Errors ?? []) {
        if (failure.Key && failure.Code !== "NoSuchKey") refused.push(failure.Key);
      }
    }
    return refused;
  }

  // Every object under a prefix.
  async listObjects(prefix: string): Promise<{ objectKey: string; modifiedAt: Date }[]> {
    const objects: { objectKey: string; modifiedAt: Date }[] = [];
    let ContinuationToken: string | undefined;
    do {
      const page = await this.#client.send(
        new ListObjectsV2Command({ Bucket: this.#bucket, Prefix: prefix, ContinuationToken }),
      );
      for (const { Key, LastModified } of page.Contents ?? []) {
        if (Key) objects.push({ objectKey: Key, modifiedAt: LastModified ?? new Date() });
      }
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
    return objects;
  }

  async downloadText(
    objectKey: string,
    bucket = this.#bucket,
    abortSignal?: AbortSignal,
  ): Promise<string> {
    const body = await this.#download(objectKey, bucket, abortSignal);
    return (await buffer(body)).toString("utf-8");
  }
}
