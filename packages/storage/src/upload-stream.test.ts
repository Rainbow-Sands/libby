import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { ObjectStorage } from "./object-storage.ts";

// A body that fails partway (a browser that disconnects during an upload)
// must not leave an incomplete multipart upload behind in the bucket.

interface FakeS3 {
  storage: ObjectStorage;
  requests: string[];
  partReceived: Promise<void>;
  close(): Promise<void>;
}

function drain(request: IncomingMessage): Promise<void> {
  return new Promise<void>((resolve) => request.resume().on("end", resolve));
}

async function fakeS3(): Promise<FakeS3> {
  const requests: string[] = [];
  let onPart!: () => void;
  const partReceived = new Promise<void>((resolve) => (onPart = resolve));

  const server: Server = createServer(async (request, response) => {
    await drain(request);
    const url = new URL(request.url ?? "/", "http://s3.test");
    if (request.method === "POST" && url.searchParams.has("uploads")) {
      requests.push("create");
      response.setHeader("content-type", "application/xml");
      response.end(
        "<InitiateMultipartUploadResult><Bucket>audio</Bucket><Key>k</Key>" +
          "<UploadId>upload-1</UploadId></InitiateMultipartUploadResult>",
      );
    } else if (request.method === "PUT" && url.searchParams.has("partNumber")) {
      requests.push(`part ${url.searchParams.get("partNumber")}`);
      response.setHeader("etag", `"etag-${url.searchParams.get("partNumber")}"`);
      response.end();
      onPart();
    } else if (request.method === "DELETE" && url.searchParams.get("uploadId") === "upload-1") {
      requests.push("abort");
      response.statusCode = 204;
      response.end();
    } else {
      requests.push(`unexpected ${request.method} ${url.pathname}${url.search}`);
      response.statusCode = 500;
      response.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const storage = new ObjectStorage({
    endpoint: `http://127.0.0.1:${port}`,
    region: "us-east-1",
    bucket: "audio",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    forcePathStyle: true,
  });
  return {
    storage,
    requests,
    partReceived,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

let s3: FakeS3 | null = null;
afterEach(async () => {
  await s3?.close();
  s3 = null;
});

describe("uploadStream", () => {
  it("aborts the multipart upload when the body fails partway", async () => {
    s3 = await fakeS3();
    const partReceived = s3.partReceived;
    const chunk = Buffer.alloc(1024 * 1024);
    let sent = 0;
    // Six MiB (one full 5 MiB part and change), then, once the bucket has
    // the first part, the connection drops.
    const body = new Readable({
      read() {
        if (sent < 6) {
          sent++;
          this.push(chunk);
          return;
        }
        void partReceived.then(() => this.destroy(new Error("aborted")));
      },
    });

    await expect(s3.storage.uploadStream("k", body, "audio/wav")).rejects.toThrow("aborted");
    expect(s3.requests).toEqual(["create", "part 1", "abort"]);
  });
});
