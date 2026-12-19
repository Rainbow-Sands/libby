// Rebuilds each fixture's transcript.json from its script.txt. On-demand
// fixtures store none: loadFixture builds it from script.txt.
//
//   pnpm --filter @rainbot/worker eval:fixtures

import { writeFileSync } from "node:fs";
import path from "node:path";
import { fixtureDir, listFixtures, loadFixture } from "./fixtures.ts";

for (const id of listFixtures()) {
  const fixture = loadFixture(id);
  if (!fixture.onDemand) {
    writeFileSync(
      path.join(fixtureDir(id), "transcript.json"),
      `${JSON.stringify(fixture.transcript, null, 2)}\n`,
    );
  }
  console.log(
    `${id}: ${fixture.lines.length} lines, ${Math.round(fixture.durationSeconds / 60)} minutes`,
  );
}
