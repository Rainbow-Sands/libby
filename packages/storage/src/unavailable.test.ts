import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ObjectStorage } from "./object-storage.ts";
import { isStorageUnavailable } from "./unavailable.ts";

let server: Server | null = null;
afterEach(async () => {
  server?.closeAllConnections();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = null;
});

function storageAt(port: number): ObjectStorage {
  return new ObjectStorage({
    endpoint: `http://127.0.0.1:${port}`,
    region: "us-east-1",
    bucket: "audio",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    forcePathStyle: true,
    timeouts: { connectMs: 1_000, idleMs: 200 },
  });
}

async function storageAnswering(handler: RequestListener): Promise<ObjectStorage> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return storageAt((server.address() as AddressInfo).port);
}

function status(code: number, name?: string): RequestListener {
  return (request, response) => {
    request.resume();
    response.statusCode = code;
    response.setHeader("content-type", "application/xml");
    response.end(name && `<Error><Code>${name}</Code><Message>${name}</Message></Error>`);
  };
}

// A port nothing listens on.
async function closedPort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const uploadError = (storage: ObjectStorage) =>
  storage.uploadBytes("k", Buffer.from("clip"), "audio/ogg").then(
    () => null,
    (error: unknown) => error,
  );

describe("a request storage fails", () => {
  it.each([
    [500, "InternalError"],
    [503, "SlowDown"],
    [507, "XMinioStorageFull"],
    [502, undefined],
    [429, "TooManyRequests"],
  ])(
    "may work later after a %i (%s)",
    async (code, name) => {
      const error = await uploadError(await storageAnswering(status(code, name)));
      expect(error).toBeInstanceOf(Error);
      expect(isStorageUnavailable(error)).toBe(true);
    },
    20_000,
  );

  it.each([
    [404, "NoSuchBucket"],
    [403, "InvalidAccessKeyId"],
    [403, "AccessDenied"],
    [501, "NotImplemented"],
  ])(
    "won't after a %i (%s)",
    async (code, name) => {
      const error = await uploadError(await storageAnswering(status(code, name)));
      expect(error).toBeInstanceOf(Error);
      expect(isStorageUnavailable(error)).toBe(false);
    },
    20_000,
  );

  it("may work later when nothing listens or nothing answers", async () => {
    expect(isStorageUnavailable(await uploadError(storageAt(await closedPort())))).toBe(true);
    const silent = await storageAnswering((request) => request.resume());
    expect(isStorageUnavailable(await uploadError(silent))).toBe(true);
  }, 20_000);

  it("isn't storage's fault when this machine's disk is full", () => {
    const full = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    expect(isStorageUnavailable(full)).toBe(false);
    expect(isStorageUnavailable(new Error("checksum mismatch"))).toBe(false);
    expect(isStorageUnavailable(undefined)).toBe(false);
  });

  it("looks through what wraps the error", () => {
    const refused = Object.assign(new Error("connect"), { code: "ECONNREFUSED" });
    expect(isStorageUnavailable(new Error("load failed", { cause: refused }))).toBe(true);
    expect(isStorageUnavailable(new AggregateError([refused]))).toBe(true);
  });
});

describe("isAnswering", () => {
  it.each([
    [200, true],
    [404, true],
    [403, true],
    [503, false],
  ])(
    "takes a %i for an answer: %s",
    async (code, answers) => {
      const storage = await storageAnswering(status(code));
      expect(await storage.isAnswering("read")).toBe(answers);
      expect(await storage.isAnswering("write")).toBe(answers);
    },
    20_000,
  );

  it("asks for reads and writes apart, in the bucket it is told", async () => {
    const asked: string[] = [];
    // A full disk: reads work, writes don't.
    const storage = await storageAnswering((request, response) => {
      asked.push(`${request.method} ${request.url?.split("?")[0]}`);
      status(request.method === "PUT" ? 507 : 200)(request, response);
    });
    expect(await storage.isAnswering("read", "artifacts")).toBe(true);
    expect(await storage.isAnswering("write", "artifacts")).toBe(false);
    expect(new Set(asked.map((one) => one.split(" ")[1]))).toEqual(
      new Set(["/artifacts/libby-storage-check"]),
    );
  }, 20_000);

  // SeaweedFS without its volume server: names and empty objects work, content doesn't.
  it("isn't taken in by a storage that keeps names but gives and takes no content", async () => {
    const storage = await storageAnswering((request, response) => {
      const hasContent = Number(request.headers["content-length"] ?? 0) > 0;
      const code = request.method === "GET" || hasContent ? 500 : 200;
      status(code)(request, response);
    });
    expect(await storage.isAnswering("read")).toBe(false);
    expect(await storage.isAnswering("write")).toBe(false);
  }, 20_000);

  it("writes the object it reads when there is none", async () => {
    let stored = false;
    let takes = true;
    const storage = await storageAnswering((request, response) => {
      if (request.method === "PUT" && takes) stored = true;
      const code = request.method === "PUT" ? (takes ? 200 : 500) : stored ? 200 : 404;
      status(code, code === 404 ? "NoSuchKey" : undefined)(request, response);
    });
    expect(await storage.isAnswering("read")).toBe(true);
    expect(stored).toBe(true);
    // A missing name alone says nothing about content.
    stored = false;
    takes = false;
    expect(await storage.isAnswering("read")).toBe(false);
  }, 20_000);

  it("still reads from a full disk that never took the object", async () => {
    const list = `<ListBucketResult><Contents><Key>old.ogg</Key><Size>9</Size></Contents></ListBucketResult>`;
    let gives = 200;
    const storage = await storageAnswering((request, response) => {
      request.resume();
      if (request.method === "PUT") return status(507)(request, response);
      if (request.url?.includes("libby-storage-check")) {
        return status(404, "NoSuchKey")(request, response);
      }
      if (request.url?.includes("old.ogg")) return status(gives)(request, response);
      response.setHeader("content-type", "application/xml");
      response.end(list);
    });
    expect(await storage.isAnswering("read")).toBe(true);
    expect(await storage.isAnswering("write")).toBe(false);
    gives = 500;
    expect(await storage.isAnswering("read")).toBe(false);
  }, 20_000);

  it("isn't fooled when the object it reads is the bad file", async () => {
    let bad = true;
    const storage = await storageAnswering((request, response) => {
      if (request.method === "PUT") bad = false;
      status(request.method === "GET" && bad ? 500 : 200)(request, response);
    });
    expect(await storage.isAnswering("read")).toBe(true);
  }, 20_000);

  it("is false, never an error, when nothing is there", async () => {
    expect(await storageAt(await closedPort()).isAnswering("read")).toBe(false);
  }, 20_000);
});
