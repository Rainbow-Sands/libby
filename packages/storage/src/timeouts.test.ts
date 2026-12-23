import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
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

async function storageAgainst(handler: Parameters<typeof createServer>[1]): Promise<ObjectStorage> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return new ObjectStorage({
    endpoint: `http://127.0.0.1:${port}`,
    region: "us-east-1",
    bucket: "audio",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    forcePathStyle: true,
    timeouts: { connectMs: 1_000, idleMs: IDLE_MS },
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
});
