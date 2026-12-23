import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { SessionArtifactKind } from "@rainbot/db";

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
// The idle limit covers a request until its response starts, not a download
// that stalls partway through its body.
export const STORAGE_TIMEOUTS: StorageTimeouts = { connectMs: 10_000, idleMs: 120_000 };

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

  constructor(config: ObjectStorageConfig) {
    this.#bucket = config.bucket;
    const { connectMs, idleMs } = config.timeouts ?? STORAGE_TIMEOUTS;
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

  async uploadFile(objectKey: string, filePath: string, contentType: string): Promise<void> {
    const file = await stat(filePath);
    const upload = new Upload({
      client: this.#client,
      params: {
        Bucket: this.#bucket,
        Key: objectKey,
        Body: createReadStream(filePath),
        ContentLength: file.size,
        ContentType: contentType,
      },
    });
    await upload.done();
  }

  // For uploads of unknown length, such as a request body on its way in.
  async uploadStream(objectKey: string, body: Readable, contentType: string): Promise<void> {
    const upload = new Upload({
      client: this.#client,
      params: { Bucket: this.#bucket, Key: objectKey, Body: body, ContentType: contentType },
    });
    await upload.done();
  }

  async downloadFile(objectKey: string, destination: string): Promise<void> {
    const response = await this.#client.send(
      new GetObjectCommand({ Bucket: this.#bucket, Key: objectKey }),
    );
    if (!response.Body) throw new Error(`Object has no body: ${objectKey}`);
    await mkdir(path.dirname(destination), { recursive: true });
    await pipeline(response.Body as NodeJS.ReadableStream, createWriteStream(destination));
  }

  async uploadArtifact(
    objectKey: string,
    body: string,
    contentType: string,
    formatVersion = 1,
  ): Promise<UploadedArtifactObject> {
    const bytes = Buffer.from(body, "utf8");
    const upload = new Upload({
      client: this.#client,
      params: {
        Bucket: this.#bucket,
        Key: objectKey,
        Body: bytes,
        ContentLength: bytes.byteLength,
        ContentType: contentType,
      },
    });
    await upload.done();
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
    const upload = new Upload({
      client: this.#client,
      params: {
        Bucket: this.#bucket,
        Key: objectKey,
        Body: body,
        ContentLength: body.byteLength,
        ContentType: contentType,
      },
    });
    await upload.done();
  }

  async downloadBytes(objectKey: string, bucket = this.#bucket): Promise<Uint8Array<ArrayBuffer>> {
    const response = await this.#client.send(
      new GetObjectCommand({ Bucket: bucket, Key: objectKey }),
    );
    if (!response.Body) throw new Error(`Object has no body: ${objectKey}`);
    return new Uint8Array(await response.Body.transformToByteArray());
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

  async downloadText(objectKey: string, bucket = this.#bucket): Promise<string> {
    const response = await this.#client.send(
      new GetObjectCommand({ Bucket: bucket, Key: objectKey }),
    );
    if (!response.Body) throw new Error(`Object has no body: ${objectKey}`);
    return response.Body.transformToString("utf-8");
  }
}
