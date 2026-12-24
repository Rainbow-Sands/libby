import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { ObjectStorage } from "./object-storage.ts";

let server: Server;
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// Storage that lists these pages of keys, one per request. Null never answers.
async function storageWith(pages: string[][] | null, bucketStatus = 200): Promise<ObjectStorage> {
  server = createServer((request, response) => {
    if (!pages) return;
    if (request.method === "HEAD") {
      response.statusCode = bucketStatus;
      return void response.end();
    }
    const { searchParams } = new URL(request.url!, "http://storage");
    expect(searchParams.get("prefix")).toBe("sessions/s1/");
    const page = Number(searchParams.get("continuation-token") ?? 0);
    const more = page + 1 < pages.length;
    response.setHeader("content-type", "application/xml");
    response.end(
      `<ListBucketResult><IsTruncated>${more}</IsTruncated>` +
        (more ? `<NextContinuationToken>${page + 1}</NextContinuationToken>` : "") +
        pages[page]!.map((key) => `<Contents><Key>${key}</Key></Contents>`).join("") +
        "</ListBucketResult>",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return new ObjectStorage({
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    region: "us-east-1",
    bucket: "audio",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
    forcePathStyle: true,
  });
}

const [A, B, C] = ["a", "b", "c"].map((name) => `sessions/s1/activations/${name}.ogg`) as [
  string,
  string,
  string,
];

it("names the objects storage doesn't have, over all pages", async () => {
  const storage = await storageWith([[A], ["sessions/s1/recording.m4a"], [C]]);
  expect(await storage.findMissing("sessions/s1/", [A, B, C], 5_000)).toEqual([B]);
  expect(await storage.findMissing("sessions/s1/", [A, C], 5_000)).toEqual([]);
});

it("calls everything missing in a bucket without any of it", async () => {
  const storage = await storageWith([[]]);
  expect(await storage.findMissing("sessions/s1/", [A, B], 5_000)).toEqual([A, B]);
});

it.each([404, 403])("doesn't know when the bucket itself answers %i", async (status) => {
  const storage = await storageWith([[]], status);
  await expect(storage.findMissing("sessions/s1/", [A], 5_000)).rejects.toThrow();
});

it("gives up on storage that never answers", async () => {
  const storage = await storageWith(null);
  await expect(storage.findMissing("sessions/s1/", [A], 200)).rejects.toThrow();
});
