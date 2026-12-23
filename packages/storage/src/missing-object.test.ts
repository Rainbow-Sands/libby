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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const storage = new ObjectStorage({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    region: "us-east-1",
    bucket: "audio",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    forcePathStyle: true,
  });
  const error = await storage.downloadFile("recordings/table.m4a", file).then(
    () => null,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(Error);
  return storage.isMissing(error);
}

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
