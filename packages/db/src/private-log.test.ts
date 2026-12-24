import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

// In a process of its own, as nothing else shows what Node prints when it ends.
const run = (code: string) => {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { DrizzleQueryError } from "drizzle-orm/errors";
       import { keepLogPrivate } from "./src/private-log.ts";
       keepLogPrivate();
       const full = Object.assign(new Error("disk full"), {
         code: "53100", severity: "ERROR", detail: "SECRET row",
       });
       const query = new DrizzleQueryError("select $1", ["SECRET"], full);
       ${code}`,
    ],
    { cwd: new URL("..", import.meta.url), encoding: "utf8" },
  );
  return { status, log: stdout + stderr };
};
const SAID = "Database error: disk full (53100)\nFailed query: select $1\n";

it.each(["log", "info", "debug", "warn", "error"])(
  "has no value of a query in what console.%s prints",
  (level) => {
    const { status, log } = run(`
      console.${level}("could not save %s:", "it", new Error("no recap", { cause: query }));
      console.${level}(Object.assign(new Error("100% busy"), { requestBodyValues: "SECRET" }), 7);
      console.${level}("only text", { a: 1 });`);
    expect(status).toBe(0);
    expect(log).toContain(`could not save it: ${SAID}Error: no recap\n    at `);
    expect(log).toMatch(/^Error: 100% busy\n(    at .*\n)*    at .* 7$/m);
    expect(log).toContain("only text { a: 1 }");
    expect(log).not.toContain("SECRET");
  },
);

it.each([
  ["thrown in a callback", "setTimeout(() => { throw query; });"],
  ["rejected with nobody waiting", "void Promise.reject(query); setTimeout(() => {}, 5000);"],
  ["thrown at the start", "await Promise.reject(query);"],
])("nor in what is printed when an error %s ends the process", (_how, code) => {
  const { status, log } = run(code);
  expect(status).toBe(1);
  expect(log).toContain(`Uncaught error, exiting: ${SAID}`);
  expect(log).not.toContain("SECRET");
});

// None of these is known to happen, but a line in a catch must never throw.
const ODD = `
  const own = (fields, error = new Error("odd")) => Object.defineProperties(error, fields);
  const fails = { get() { throw new Error("SECRET getter"); } };
  const itself = new Error("its own cause"); itself.cause = itself;
  const [a, b] = [new Error("a"), new Error("b")]; a.cause = b; b.cause = a;
  const holdsItself = new AggregateError([], "holds itself"); holdsItself.errors.push(holdsItself);
  let long = new Error("the first"); for (let i = 0; i < 12_000; i++) long = new Error("n" + i, { cause: long });
  const odd = {
    itself, a, holdsItself, long,
    noErrors: own({ errors: { value: undefined } }, new AggregateError([], "none")),
    message: own({ message: fails }), cause: own({ cause: fails }), stack: own({ stack: fails }),
    noStack: own({ stack: { value: null } }), symbol: own({ name: { value: Symbol("name") } }),
    object: own({ message: { value: { a: "SECRET" } } }),
    noMessage: own({ message: { value: undefined }, code: { value: "42P01" }, severity: { value: "ERROR" } }),
    proxy: new Proxy(new Error("SECRET"), { get() { throw new Error("no"); }, getPrototypeOf() { throw new Error("no"); } }),
  };
`;

it("prints a line for any error, and goes on", () => {
  const began = performance.now();
  const { status, log } = run(`${ODD}
    for (const [name, error] of Object.entries(odd)) {
      console.error("line of " + name + ":", error);
      console.error(error);
    }
    console.log("went on");`);
  expect(log).toMatch(/^went on\n/);
  expect(status).toBe(0);
  expect(log.match(/^line of /gm)).toHaveLength(13);
  expect(log).toContain("line of itself: Error: its own cause\n");
  expect(log).toContain("line of message: an error that Libby can't print\n");
  expect(log).not.toContain("SECRET");
  expect(performance.now() - began).toBeLessThan(5_000);
});

it.each(["itself", "message", "noStack", "noMessage", "proxy"])(
  "ends the process as any other error does: %s",
  (name) => {
    for (const how of [
      `setTimeout(() => { throw odd.${name}; });`,
      `void Promise.reject(odd.${name});`,
    ]) {
      const { status, log } = run(`${ODD}
        process.on("exit", () => console.log("cleaned up"));
        ${how}
        setTimeout(() => {}, 5000);`);
      expect(log).toMatch(/^cleaned up\nUncaught error, exiting: /);
      expect(log).not.toContain("SECRET");
      expect(status).toBe(1);
    }
  },
);
