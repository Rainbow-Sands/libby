// Scratch experiment: one ledger call over a fixed fixture transcript with a chosen cast legend and cast rule.
// usage: ledger-var.mjs <legend: old|new> <rule: old|current|path-to-text> <label> <i> [fixture]
import { readFileSync, writeFileSync } from "node:fs";
const { evalTarget } = await import("../../../src/eval/harness.ts");
const { completeObject } = await import("../../../src/summarization-inference.ts");
const { createSessionLedger } = await import("../../../src/record-pipeline.ts");
const { checkQuotes } = await import("../../../src/eval/checks.ts");
const f = await import("../../../src/eval/fixtures.ts");
const db = await import("../../../../db/src/transcript.ts");
const [legend, rule, label, i, fixtureId = "starfall"] = process.argv.slice(2);
const fx = f.loadFixture(fixtureId);
const material = f.fixtureMaterial(fx);
if (legend === "old") material.transcript = db.formatTranscriptForInference(fx.transcript, db.characterCast(f.fixtureTable(fx)));
const OLD_RULE = "- The cast legend maps players to the characters they play. A user with no character is usually the game master (GM), who narrates and voices every NPC, so work out which NPC is speaking from context.\n";
const CURRENT = /- The cast legend says who is at the table\..*\n- A player marked .*\n/;
const NEW_ENTITIES = /- entities: every named character, NPC, place, faction and notable item involved, including [^\n]*?\.(?= Use)/;
const target = evalTarget({ kind: "openai-compatible", baseUrl: "http://localhost:9292/v1", apiKey: null, model: "qwen4-35b-a3b", reasoningEffort: null });
let systemUsed;
const ledger = await createSessionLedger(material, async (prompt, system, schema, name) => {
  if (rule !== "current") {
    const text = rule === "old" ? OLD_RULE : readFileSync(rule, "utf8").trimEnd() + "\n";
    if (!CURRENT.test(system)) throw new Error("rule not found");
    system = system.replace(CURRENT, text);
    if (rule === "old") {
      if (!NEW_ENTITIES.test(system)) throw new Error("entities line not found");
      system = system.replace(NEW_ENTITIES, "- entities: every named character, NPC, place, faction and notable item involved.");
      system = system.replace(" Credit each to the character the cast legend names, the NPC speaking, or the username of anyone without a character.", "");
    }
  }
  if (process.env.LEDGER_ENTITIES) {
    const before = "- entities: every named character, NPC, place, faction and notable item involved.";
    if (!system.includes(before)) throw new Error("entities line not found");
    system = system.replace(before, process.env.LEDGER_ENTITIES);
  }
  systemUsed = system;
  return (await completeObject(target, prompt, system, schema, name)).object;
});
const ents = ledger.entities.map((e) => e.name);
const has = (re) => ents.some((n) => re.test(n));
const q = checkQuotes({ ledger, recap: null, title: null, worldUpdate: null, renames: null, worldAfter: null, proposedLinks: null, links: null },
  { lines: fx.lines, durationSeconds: fx.durationSeconds, members: fx.members, world: f.fixtureWorld(fx), expectations: fx.expectations }).find((c) => c.id === "quote-speakers");
const text = JSON.stringify(ledger).toLowerCase();
const out = { label, i, fixture: fixtureId, entities: ents.length, hullC: has(/section c/i), debris: has(/debris/i),
  speakers: q.value, cleric: /the cleric/.test(text), deckhandCredit: ledger.quotes.some((x) => /deckhand/i.test(x.speaker)) || ledger.entities.some((e) => /deckhand/i.test(e.name)) };
writeFileSync("ab/" + label + "-" + fixtureId + "-" + i + ".json", JSON.stringify({ out, ledger }, null, 2));
console.log(JSON.stringify(out));
