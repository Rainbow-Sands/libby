import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { ObjectStorage } from "./object-storage.ts";

let server: Server;
const file = path.join(tmpdir(), `libby-missing-object-${process.pid}`);
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(file, { force: true });
});

async function storageAt(listening: Server): Promise<ObjectStorage> {
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  return new ObjectStorage({
    endpoint: `http://127.0.0.1:${(listening.address() as AddressInfo).port}`,
    region: "us-east-1",
    bucket: "audio",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    forcePathStyle: true,
  });
}

// Whether the object counts as missing after storage answers its download, and
// a question about the bucket, like this.
async function isMissing(status: number, code: string, bucketStatus: number): Promise<boolean> {
  server = createServer((request, response) => {
    if (request.method === "HEAD") {
      response.statusCode = bucketStatus;
      return void response.end();
    }
    response.statusCode = status;
    response.setHeader("content-type", "application/xml");
    response.end(`<Error><Code>${code}</Code><Message>${code}</Message></Error>`);
  });
  const storage = await storageAt(server);
  const error = await storage.downloadFile("recordings/table.m4a", file).then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(Error);
  return storage.isMissing(error);
}

it("asks about the bucket that the download was from", async () => {
  server = createServer((request, response) => {
    response.statusCode = request.url!.startsWith("/old") ? 404 : 200;
    response.end();
  });
  const storage = await storageAt(server);
  const error = Object.assign(new Error("gone"), { name: "NoSuchKey" });
  expect(await storage.isMissing(error, "old")).toBe(false);
  expect(await storage.isMissing(error)).toBe(true);
});

it("tells when an object was stored, and throws for one that isn't there", async () => {
  server = createServer((request, response) => {
    if (!request.url!.startsWith("/audio/uploads/room-1.json")) response.statusCode = 404;
    response.setHeader("last-modified", "Mon, 14 Dec 2026 01:00:00 GMT");
    response.end();
  });
  const storage = await storageAt(server);
  expect(await storage.modifiedAt("uploads/room-1.json")).toEqual(
    new Date("2026-12-14T01:00:00.000Z"),
  );
  await expect(storage.modifiedAt("uploads/room-2.json")).rejects.toThrow();
});

it("takes an object for new when storage doesn't say when it was stored", async () => {
  server = createServer((_request, response) => void response.end());
  const storage = await storageAt(server);
  const before = Date.now();
  const at = (await storage.modifiedAt("uploads/room-1.json")).getTime();
  expect(at).toBeGreaterThanOrEqual(before);
  expect(at).toBeLessThanOrEqual(Date.now());
});

it("gives up on contents that never come", async () => {
  server = createServer((_request, response) => {
    response.writeHead(200, { "content-length": "10" });
    response.write("half");
  });
  const storage = await storageAt(server);
  await expect(storage.downloadText("t.json", "old", AbortSignal.timeout(200))).rejects.toThrow();
});

it("tells that storage doesn't have an object", async () => {
  expect(await isMissing(404, "NoSuchKey", 200)).toBe(true);
});

it.each([
  [404, "NoSuchBucket", 404],
  [403, "AccessDenied", 200],
  [400, "ExpiredToken", 200],
  // SeaweedFS, when the whole bucket is missing.
  [404, "NoSuchKey", 404],
  [404, "NoSuchKey", 403],
])("says nothing of the object on %i %s with a bucket that answers %i", async (...answer) => {
  expect(await isMissing(...answer)).toBe(false);
});

// Storage that answers a HEAD of the object and of its bucket like this.
async function isGone(status: number, bucketStatus: number): Promise<boolean> {
  server = createServer((request, response) => {
    response.statusCode = request.url!.includes("table.m4a") ? status : bucketStatus;
    response.end();
  });
  return (await storageAt(server)).isGone("recordings/table.m4a");
}

it("tells for sure whether an object is gone, or not at all", async () => {
  expect(await isGone(404, 200)).toBe(true);
});

it("tells that an object is there", async () => {
  expect(await isGone(200, 200)).toBe(false);
});

it.each([
  [403, 200],
  [400, 200],
  [404, 404],
  [404, 403],
])("can't tell on %i with a bucket that answers %i", async (...answer) => {
  await expect(isGone(...answer)).rejects.toThrow();
});

it("lists every object under a prefix, however many pages there are", async () => {
  const asked: (string | null)[] = [];
  server = createServer((request, response) => {
    const token = new URL(request.url!, "http://s3.test").searchParams.get("continuation-token");
    asked.push(token);
    const page = Number(token ?? 1);
    const more = page < 3;
    response.setHeader("content-type", "application/xml");
    response.end(
      `<ListBucketResult><IsTruncated>${more}</IsTruncated>` +
        (more ? `<NextContinuationToken>${page + 1}</NextContinuationToken>` : "") +
        `<Contents><Key>uploads/${page}.json</Key>` +
        "<LastModified>2026-12-23T18:00:00.000Z</LastModified></Contents></ListBucketResult>",
    );
  });
  const objects = await (await storageAt(server)).listObjects("uploads/");
  expect(objects.map(({ objectKey }) => objectKey)).toEqual(
    [1, 2, 3].map((n) => `uploads/${n}.json`),
  );
  expect(asked).toEqual([null, "2", "3"]);
});
