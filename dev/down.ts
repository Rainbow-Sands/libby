// `pnpm dev:down`: stops this checkout's dev stack (docker-compose.dev.yml)
// and keeps its data; `pnpm dev:down --volumes` also deletes the data.
//
// It only acts on the Compose project named by LIBBY_DEV_PROJECT in this
// checkout's .env, and refuses when that project's containers were started
// from another folder, so it never stops another checkout's stack.
import { PROJECT_KEY, readEnv } from "./stack.ts";
import { composeArgs, projectState, readDotenv, root, run } from "./tools.ts";

const project = readEnv(readDotenv() ?? "")[PROJECT_KEY];
if (!project) {
  console.error(
    `.env has no ${PROJECT_KEY}, so this checkout has no dev stack of its own to stop. Run pnpm dev:setup to create one.`,
  );
  process.exit(1);
}
const others = projectState(project).folders.filter((folder) => folder !== root);
if (others.length > 0) {
  console.error(
    `Compose project ${project} was started from ${others[0]}, not ${root}; leaving it alone. Set ${PROJECT_KEY} in .env to this checkout's project.`,
  );
  process.exit(1);
}

const volumes = process.argv.includes("--volumes") || process.argv.includes("-v");
run("docker", composeArgs(project, volumes ? ["down", "--volumes"] : ["down"]));
console.log(
  volumes ? `Stopped ${project} and deleted its data.` : `Stopped ${project}; its data is kept.`,
);
