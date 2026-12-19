// `pnpm dev:down`: stops this checkout's dev stack (docker-compose.dev.yml)
// and keeps its data; `pnpm dev:down --volumes` also deletes the data.
//
// It only acts on the Compose project named by LIBBY_DEV_PROJECT in this
// checkout's .env, and only once that project is shown to be this
// checkout's: every volume labelled with this folder and every container
// started from it. Anything else, unknown included, is refused.
import { PROJECT_KEY, ROOT_KEY, notOwnedMessage, readEnv } from "./stack.ts";
import { composeArgs, projectOwner, readDotenv, root, run } from "./tools.ts";

const project = readEnv(readDotenv() ?? "")[PROJECT_KEY];
if (!project) {
  console.error(
    `.env has no ${PROJECT_KEY}, so this checkout has no dev stack of its own to stop. Run pnpm dev:setup to create one.`,
  );
  process.exit(1);
}
const owner = projectOwner(project);
if (owner.kind === "none") {
  console.log(`Compose project ${project} has no containers or volumes; nothing to stop.`);
  process.exit(0);
}
if (owner.kind !== "this") {
  console.error(notOwnedMessage(project, owner, root));
  process.exit(1);
}

const volumes = process.argv.includes("--volumes") || process.argv.includes("-v");
run("docker", composeArgs(project, volumes ? ["down", "--volumes"] : ["down"]), undefined, {
  [ROOT_KEY]: root,
});
console.log(
  volumes ? `Stopped ${project} and deleted its data.` : `Stopped ${project}; its data is kept.`,
);
