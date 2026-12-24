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
