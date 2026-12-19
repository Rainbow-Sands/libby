import { createServer, type Server } from "node:net";
import { describe, expect, it } from "vitest";
import {
  PORT_RANGE,
  chooseProjectName,
  choosePorts,
  derivedBasePort,
  hashedProjectNameFor,
  isPortFree,
  isValidProjectName,
  mergeEnv,
  ownerFrom,
  projectNameFor,
  readEnv,
  resolveStack,
  stackEnv,
  type ProjectOwner,
} from "./stack.ts";

const ROOT = "/home/someone/workspaces/libby/bannerfish";
const allFree = async () => true;
const NONE: ProjectOwner = { kind: "none" };
const THIS: ProjectOwner = { kind: "this" };
const OTHER: ProjectOwner = { kind: "other", folder: "/home/someone/elsewhere/bannerfish" };
const UNKNOWN: ProjectOwner = { kind: "unknown" };
const nobody = async () => NONE;

describe("projectNameFor", () => {
  it("prefixes the folder name", () => {
    expect(projectNameFor("bannerfish")).toBe("libby-dev-bannerfish");
  });

  it("turns anything Compose rejects into dashes", () => {
    expect(projectNameFor("My Branch.v2 (copy)")).toBe("libby-dev-my-branch-v2-copy");
    expect(projectNameFor("__Feature__x__")).toBe("libby-dev-feature__x");
    expect(isValidProjectName(projectNameFor("..ünïcode!!"))).toBe(true);
  });

  it("falls back when nothing of the folder name is left", () => {
    expect(projectNameFor("!!!")).toBe("libby-dev-workspace");
  });

  it("keeps long names short", () => {
    const name = projectNameFor("a".repeat(39) + "-" + "b".repeat(100));
    expect(name).toBe(`libby-dev-${"a".repeat(39)}`);
    expect(isValidProjectName(name)).toBe(true);
  });
});

describe("chooseProjectName", () => {
  it("uses the folder name when the project is free or already this checkout's", async () => {
    expect(await chooseProjectName(ROOT, nobody)).toBe("libby-dev-bannerfish");
    expect(await chooseProjectName(ROOT, async () => THIS)).toBe("libby-dev-bannerfish");
  });

  it("adds a hash of the full path when another checkout with the same folder name has it", async () => {
    const name = await chooseProjectName(ROOT, async (project) =>
      project === "libby-dev-bannerfish" ? OTHER : NONE,
    );
    expect(name).toMatch(/^libby-dev-bannerfish-[0-9a-f]{6}$/);
    expect(name).toBe(hashedProjectNameFor(ROOT));
    expect(hashedProjectNameFor("/elsewhere/bannerfish")).not.toBe(name);
  });

  it("adds the hash when the folder's project has unlabelled volumes", async () => {
    expect(await chooseProjectName(ROOT, async () => UNKNOWN)).toBe(hashedProjectNameFor(ROOT));
  });
});

describe("ownerFrom", () => {
  const ELSEWHERE = "/home/someone/elsewhere/bannerfish";

  it("sees no project when nothing exists", () => {
    expect(ownerFrom({ containers: [], volumes: [] }, ROOT)).toEqual({ kind: "none" });
  });

  it("proves ownership only when every volume and container is this checkout's", () => {
    expect(ownerFrom({ containers: [ROOT, ROOT], volumes: [ROOT, ROOT] }, ROOT)).toEqual(THIS);
    // Stopped with `dev:down`: the labelled volumes are enough.
    expect(ownerFrom({ containers: [], volumes: [ROOT, ROOT] }, ROOT)).toEqual(THIS);
  });

  it("names another checkout from its volume labels, with no containers left", () => {
    // The stack another checkout stopped with a plain `dev:down`: dev:down
    // --volumes here must not delete its data.
    expect(ownerFrom({ containers: [], volumes: [ELSEWHERE, ELSEWHERE] }, ROOT)).toEqual({
      kind: "other",
      folder: ELSEWHERE,
    });
  });

  it("names another checkout when any container or volume is its", () => {
    expect(ownerFrom({ containers: [ROOT, ELSEWHERE], volumes: [ROOT, ROOT] }, ROOT)).toMatchObject(
      {
        kind: "other",
      },
    );
    expect(ownerFrom({ containers: [ROOT], volumes: [ROOT, ELSEWHERE] }, ROOT)).toMatchObject({
      kind: "other",
    });
  });

  it("calls it unknown when nothing proves who created it", () => {
    expect(ownerFrom({ containers: [], volumes: ["", ""] }, ROOT)).toEqual(UNKNOWN);
    expect(ownerFrom({ containers: [ROOT], volumes: [ROOT, ""] }, ROOT)).toEqual(UNKNOWN);
    expect(ownerFrom({ containers: [ROOT, ROOT], volumes: [] }, ROOT)).toEqual(UNKNOWN);
  });
});

describe("port derivation", () => {
  it("is deterministic, even and inside the range", () => {
    for (const key of [ROOT, "/a", "/b/c", "x"]) {
      const port = derivedBasePort(key);
      expect(derivedBasePort(key)).toBe(port);
      expect(port % 2).toBe(0);
      expect(port).toBeGreaterThanOrEqual(PORT_RANGE.first);
      expect(port + 1).toBeLessThanOrEqual(PORT_RANGE.last);
    }
    expect(derivedBasePort("/a/one")).not.toBe(derivedBasePort("/a/two"));
  });

  it("takes the derived pair when both ports are free", async () => {
    const base = derivedBasePort(ROOT);
    expect(await choosePorts(ROOT, allFree)).toEqual({ pgPort: base, s3Port: base + 1 });
  });

  it("moves to the next pair when either port is taken", async () => {
    const base = derivedBasePort(ROOT);
    const taken = new Set([base + 1, base + 2]);
    expect(await choosePorts(ROOT, async (port) => !taken.has(port))).toEqual({
      pgPort: base + 4,
      s3Port: base + 5,
    });
  });

  it("wraps around to the start of the range", async () => {
    const key = [...Array(10000).keys()]
      .map((i) => `/k${i}`)
      .find((k) => derivedBasePort(k) === PORT_RANGE.last - 1);
    if (!key) throw new Error("no key derives the last pair");
    expect(await choosePorts(key, async (port) => port < PORT_RANGE.last - 1)).toEqual({
      pgPort: PORT_RANGE.first,
      s3Port: PORT_RANGE.first + 1,
    });
  });

  it("gives up with a way out", async () => {
    await expect(choosePorts(ROOT, async () => false, 3)).rejects.toThrow(/LIBBY_DEV_PORT_BASE/);
  });

  it("sees a port someone listens on as taken", async () => {
    const server: Server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    try {
      expect(await isPortFree(address.port)).toBe(false);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(await isPortFree(address.port)).toBe(true);
  });
});

describe("resolveStack", () => {
  const resolve = (dotenv: Record<string, string>, shell: Record<string, string> = {}) =>
    resolveStack({ root: ROOT, dotenv, shell, isFree: allFree, ownerOf: nobody });

  it("derives everything for a new checkout", async () => {
    const base = derivedBasePort(ROOT);
    expect(await resolve({})).toEqual({
      project: "libby-dev-bannerfish",
      pgPort: base,
      s3Port: base + 1,
    });
  });

  it("keeps what .env already holds, whatever the shell says", async () => {
    const dotenv = {
      LIBBY_DEV_PROJECT: "libby-dev-mine",
      LIBBY_DEV_PG_PORT: "25000",
      LIBBY_DEV_S3_PORT: "25001",
    };
    const stack = await resolveStack({
      root: ROOT,
      dotenv,
      shell: { LIBBY_DEV_PROJECT: "other", LIBBY_DEV_PG_PORT: "1" },
      isFree: async () => false,
      ownerOf: async () => THIS,
    });
    expect(stack).toEqual({ project: "libby-dev-mine", pgPort: 25000, s3Port: 25001 });
  });

  it("takes overrides from the shell for values .env lacks", async () => {
    expect(
      await resolve(
        {},
        {
          LIBBY_DEV_PROJECT: "libby-agent-7",
          LIBBY_DEV_PG_PORT: "40000",
          LIBBY_DEV_S3_PORT: "40001",
        },
      ),
    ).toEqual({ project: "libby-agent-7", pgPort: 40000, s3Port: 40001 });
  });

  it("uses LIBBY_DEV_PORT_BASE for both ports, under the single-port overrides", async () => {
    expect(await resolve({ LIBBY_DEV_PORT_BASE: "41000" })).toMatchObject({
      pgPort: 41000,
      s3Port: 41001,
    });
    expect(
      await resolve({ LIBBY_DEV_PORT_BASE: "41000" }, { LIBBY_DEV_S3_PORT: "42000" }),
    ).toMatchObject({
      pgPort: 41000,
      s3Port: 42000,
    });
  });

  it("fills in only the port that isn't given, without reusing the other", async () => {
    const base = derivedBasePort(ROOT);
    expect(await resolve({ LIBBY_DEV_S3_PORT: String(base + 1) })).toMatchObject({
      pgPort: base + 2,
      s3Port: base + 1,
    });
  });

  it("refuses a project from a copied .env that another checkout owns", async () => {
    const copied = {
      LIBBY_DEV_PROJECT: "libby-dev-original",
      LIBBY_DEV_PG_PORT: "25000",
      LIBBY_DEV_S3_PORT: "25001",
    };
    const attempt = resolveStack({
      root: ROOT,
      dotenv: copied,
      shell: {},
      isFree: allFree,
      ownerOf: async () => OTHER,
    });
    await expect(attempt).rejects.toThrow(/belongs to the checkout at \/home\/someone\/elsewhere/);
    await expect(attempt).rejects.toThrow(/delete its LIBBY_DEV_PROJECT/);
  });

  it("refuses a project nothing shows this checkout created, from .env or the shell", async () => {
    const named: Record<string, string> = { LIBBY_DEV_PROJECT: "libby-dev-old" };
    for (const [dotenv, shell] of [
      [named, {}],
      [{}, named],
    ]) {
      await expect(
        resolveStack({ root: ROOT, dotenv, shell, isFree: allFree, ownerOf: async () => UNKNOWN }),
      ).rejects.toThrow(/libby-dev-old already exists, and nothing shows/);
    }
  });

  it("reattaches to this checkout's own project", async () => {
    const stack = await resolveStack({
      root: ROOT,
      dotenv: { LIBBY_DEV_PROJECT: "libby-dev-mine" },
      shell: {},
      isFree: allFree,
      ownerOf: async () => THIS,
    });
    expect(stack.project).toBe("libby-dev-mine");
  });

  it("refuses names and ports Compose can't use", async () => {
    await expect(resolve({ LIBBY_DEV_PROJECT: "Libby Dev" })).rejects.toThrow(
      /Compose project name/,
    );
    await expect(resolve({ LIBBY_DEV_PG_PORT: "70000" })).rejects.toThrow(/not a port/);
    await expect(
      resolve({ LIBBY_DEV_PG_PORT: "30000", LIBBY_DEV_S3_PORT: "30000" }),
    ).rejects.toThrow(/share port/);
  });
});

describe("stackEnv", () => {
  it("points DATABASE_URL and S3_ENDPOINT at the stack's ports", () => {
    const stack = { project: "libby-dev-x", pgPort: 25000, s3Port: 25001 };
    expect(stackEnv(stack, { POSTGRES_PASSWORD: "p@ss word" })).toEqual({
      LIBBY_DEV_PROJECT: "libby-dev-x",
      LIBBY_DEV_PG_PORT: "25000",
      LIBBY_DEV_S3_PORT: "25001",
      DATABASE_URL: "postgresql://rainbot:p%40ss%20word@localhost:25000/rainbot",
      S3_ENDPOINT: "http://localhost:25001",
    });
  });
});

describe("mergeEnv", () => {
  const placeholders = {
    DATABASE_URL: "postgresql://rainbot:change-me@localhost:5432/rainbot",
    S3_ENDPOINT: "http://localhost:8333",
  };
  const values = {
    LIBBY_DEV_PROJECT: "libby-dev-x",
    LIBBY_DEV_PG_PORT: "25000",
    LIBBY_DEV_S3_PORT: "25001",
    DATABASE_URL: "postgresql://rainbot:change-me@localhost:25000/rainbot",
    S3_ENDPOINT: "http://localhost:25001",
  };

  it("fills a fresh .env.example in place", () => {
    const example = [
      "SESSION_SECRET=abc",
      `DATABASE_URL=${placeholders.DATABASE_URL}`,
      `S3_ENDPOINT=${placeholders.S3_ENDPOINT}`,
      "# LIBBY_DEV_PROJECT=",
      "# LIBBY_DEV_PG_PORT=",
      "# LIBBY_DEV_S3_PORT=",
      "# LIBBY_DEV_PORT_BASE=",
      "",
    ].join("\n");
    const result = mergeEnv(example, values, placeholders);
    expect(result.text).toBe(
      [
        "SESSION_SECRET=abc",
        `DATABASE_URL=${values.DATABASE_URL}`,
        `S3_ENDPOINT=${values.S3_ENDPOINT}`,
        "LIBBY_DEV_PROJECT=libby-dev-x",
        "LIBBY_DEV_PG_PORT=25000",
        "LIBBY_DEV_S3_PORT=25001",
        "# LIBBY_DEV_PORT_BASE=",
        "",
      ].join("\n"),
    );
    expect(result.added).toEqual(["LIBBY_DEV_PROJECT", "LIBBY_DEV_PG_PORT", "LIBBY_DEV_S3_PORT"]);
    expect(result.replaced).toEqual(["DATABASE_URL", "S3_ENDPOINT"]);
    expect(readEnv(result.text)).toMatchObject(values);
  });

  it("appends missing keys to an older .env and keeps every line it had", () => {
    const old = "# mine\nDISCORD_TOKEN=secret\nDATABASE_URL=postgresql://me@db.internal/x\n";
    const result = mergeEnv(old, values, placeholders);
    expect(result.text.startsWith(old)).toBe(true);
    expect(result.added).toEqual([
      "LIBBY_DEV_PROJECT",
      "LIBBY_DEV_PG_PORT",
      "LIBBY_DEV_S3_PORT",
      "S3_ENDPOINT",
    ]);
    expect(result.kept).toEqual(["DATABASE_URL"]);
    expect(readEnv(result.text)).toMatchObject({
      DISCORD_TOKEN: "secret",
      DATABASE_URL: "postgresql://me@db.internal/x",
      LIBBY_DEV_PROJECT: "libby-dev-x",
      S3_ENDPOINT: values.S3_ENDPOINT,
    });
  });

  it("changes nothing on a second run", () => {
    const once = mergeEnv("A=1\n", values, placeholders).text;
    const twice = mergeEnv(once, values, placeholders);
    expect(twice.text).toBe(once);
    expect(twice).toMatchObject({ added: [], replaced: [], kept: [] });
  });

  it("rewrites the line in effect when a key appears twice", () => {
    const text = `DATABASE_URL=postgresql://me@db.internal/x\nDATABASE_URL=${placeholders.DATABASE_URL}\n`;
    const result = mergeEnv(text, { DATABASE_URL: values.DATABASE_URL }, placeholders);
    expect(result.text).toBe(
      `DATABASE_URL=postgresql://me@db.internal/x\nDATABASE_URL=${values.DATABASE_URL}\n`,
    );
    expect(readEnv(result.text).DATABASE_URL).toBe(values.DATABASE_URL);
  });

  it("keeps a commented-out value and adds the key after it", () => {
    const text = "# S3_ENDPOINT=https://s3.example.com\n";
    const result = mergeEnv(text, { S3_ENDPOINT: values.S3_ENDPOINT }, placeholders);
    expect(result.text.startsWith(text)).toBe(true);
    expect(readEnv(result.text).S3_ENDPOINT).toBe(values.S3_ENDPOINT);
  });

  it("keeps a project or port the person set", () => {
    const text = "LIBBY_DEV_PROJECT=libby-dev-chosen\nexport LIBBY_DEV_PG_PORT=26000\n";
    const result = mergeEnv(text, values, placeholders);
    expect(result.kept).toEqual(["LIBBY_DEV_PROJECT", "LIBBY_DEV_PG_PORT"]);
    expect(readEnv(result.text).LIBBY_DEV_PROJECT).toBe("libby-dev-chosen");
  });
});
