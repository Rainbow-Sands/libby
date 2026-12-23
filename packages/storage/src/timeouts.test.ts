import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { ObjectStorage } from "./object-storage.ts";

const IDLE_MS = 400;

let server: Server | null = null;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

async function storageAgainst(
  handler: Parameters<typeof createServer>[1],
  idleMs = IDLE_MS,
): Promise<ObjectStorage> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return new ObjectStorage({
    endpoint: `http://127.0.0.1:${port}`,
    region: "us-east-1",
    bucket: "audio",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    forcePathStyle: true,
    timeouts: { connectMs: 1_000, idleMs },
  });
}

const answer = (response: ServerResponse, body = "") => {
  response.setHeader("etag", '"e"');
  response.setHeader("content-type", "application/xml");
  response.end(body);
};

describe("storage timeouts", () => {
  it("fails an upload that storage accepts and never answers", async () => {
    let requests = 0;
    const storage = await storageAgainst((request) => {
      requests++;
      request.resume();
    });

    await expect(storage.uploadBytes("k", Buffer.alloc(1024), "audio/ogg")).rejects.toMatchObject({
      name: "TimeoutError",
    });
    // The SDK's own retries still apply.
    expect(requests).toBe(3);
  }, 15_000);

  it("lets a request take far longer than the idle limit while bytes keep moving", async () => {
    let requests = 0;
    const storage = await storageAgainst((request, response) => {
      requests++;
      request.resume();
      const working = setInterval(() => response.writeProcessing(), IDLE_MS / 4);
      setTimeout(() => {
        clearInterval(working);
        answer(response);
      }, IDLE_MS * 3);
    });
    const started = Date.now();

    await storage.uploadBytes("k", Buffer.alloc(1024), "audio/wav");

    expect(Date.now() - started).toBeGreaterThan(IDLE_MS * 2);
    expect(requests).toBe(1);
  }, 15_000);

  it("doesn't count a slow sender's pauses against storage", async () => {
    const storage = await storageAgainst((request, response) => {
      request.resume().on("end", () => {
        const query = new URL(request.url ?? "/", "http://s3.test").searchParams;
        if (query.has("uploads")) {
          answer(
            response,
            "<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>",
          );
        } else if (request.method === "POST") {
          answer(
            response,
            "<CompleteMultipartUploadResult><ETag>e</ETag></CompleteMultipartUploadResult>",
          );
        } else answer(response);
      });
    });
    async function* slowly() {
      yield Buffer.alloc(6 * 1024 * 1024);
      await new Promise((resolve) => setTimeout(resolve, IDLE_MS * 3));
      yield Buffer.alloc(6 * 1024 * 1024);
    }

    await expect(
      storage.uploadStream("k", Readable.from(slowly()), "audio/wav"),
    ).resolves.toBeUndefined();
  }, 15_000);

  it("fails a download whose body stops partway", async () => {
    // From 6s up, the SDK drops its own timer when a response starts at once.
    const storage = await storageAgainst((request, response) => {
      request.resume();
      response.writeHead(200, { "content-length": "1000" });
      response.write("only the start");
    }, 6_000);

    const failures = await Promise.allSettled([
      storage.downloadText("k"),
      storage.downloadBytes("k"),
      storage.downloadFile("k", path.join(tmpdir(), `libby-stalled-${process.pid}`)),
    ]);
    await rm(path.join(tmpdir(), `libby-stalled-${process.pid}`), { force: true });

    expect(failures).toMatchObject(
      Array.from({ length: 3 }, () => ({ status: "rejected", reason: { name: "TimeoutError" } })),
    );
  }, 15_000);

  it("doesn't count a slow reader's pauses against storage", async () => {
    const size = 32 * 1024 * 1024;
    const storage = await storageAgainst((request, response) => {
      request.resume();
      response.writeHead(200, { "content-length": String(size) });
      response.end(Buffer.alloc(size));
    }, 6_000); // As above, only the download's own timer is left from 6s up.

    // A pipe nobody reads for a while stands in for a disk that is slow.
    const pipe = path.join(tmpdir(), `libby-slow-disk-${process.pid}`);
    execFileSync("mkfifo", [pipe]);
    let read = 0;
    try {
      const download = storage.downloadFile("k", pipe);
      download.catch(() => undefined);
      for await (const chunk of createReadStream(pipe)) {
        if (read === 0) await new Promise((resolve) => setTimeout(resolve, 8_000));
        read += (chunk as Buffer).length;
      }
      await download;
    } finally {
      await rm(pipe, { force: true });
    }
    expect(read).toBe(size);
  }, 15_000);

  it("lets a download take longer than the idle limit while bytes keep coming", async () => {
    const storage = await storageAgainst((request, response) => {
      request.resume();
      let left = 12;
      response.writeHead(200, { "content-length": String(left) });
      const timer = setInterval(() => {
        response.write("x");
        if (--left === 0) {
          clearInterval(timer);
          response.end();
        }
      }, IDLE_MS / 4);
    });

    await expect(storage.downloadText("k")).resolves.toBe("x".repeat(12));
  }, 15_000);
});

describe("completing a large upload", () => {
  const SIZE = 6 * 1024 * 1024;

  // Storage that puts the parts together but answers too late, and no longer
  // knows the upload when asked again.
  async function slowToComplete(storedBytes: number): Promise<ObjectStorage> {
    let completes = 0;
    return storageAgainst((request, response) => {
      request.resume().on("end", () => {
        const query = new URL(request.url ?? "/", "http://s3.test").searchParams;
        if (request.method === "HEAD") {
          response.setHeader("content-length", String(storedBytes));
          response.end();
        } else if (query.has("uploads")) {
          answer(
            response,
            "<InitiateMultipartUploadResult><UploadId>u</UploadId></InitiateMultipartUploadResult>",
          );
        } else if (request.method === "POST") {
          if (++completes === 1) return;
          response.statusCode = 404;
          answer(response, "<Error><Code>NoSuchUpload</Code><Message>gone</Message></Error>");
        } else answer(response);
      });
    });
  }

  it("counts as uploaded when storage finished after the idle limit", async () => {
    const storage = await slowToComplete(SIZE);

    await expect(
      storage.uploadStream("k", Readable.from([Buffer.alloc(SIZE)]), "audio/wav"),
    ).resolves.toBeUndefined();
  }, 15_000);

  it("fails when the stored object isn't the whole upload", async () => {
    const storage = await slowToComplete(SIZE - 1);

    await expect(
      storage.uploadStream("k", Readable.from([Buffer.alloc(SIZE)]), "audio/wav"),
    ).rejects.toMatchObject({ name: "NoSuchUpload" });
  }, 15_000);
});
