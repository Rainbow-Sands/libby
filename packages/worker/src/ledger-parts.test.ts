import { APICallError } from "ai";
import { expect, test } from "vitest";
import type { RecapSections, SessionLedger, WorldUpdate } from "@rainbot/db";
import {
  DEFAULT_CONTEXT_TOKENS,
  estimateTokens,
  ledgerWindowTokens,
  maxOutputTokens,
  smallerLimits,
  WORLD_OUTPUT_MAX_TOKENS,
  type PromptLimits,
} from "./context-budget.ts";
import { ContextOverflowError, OutputTruncatedError } from "./errors.ts";
import {
  createRecap,
  createSessionLedger,
  createWorldUpdate,
  mergeWorldUpdates,
  outputBudget,
  worldBatches,
  type CompleteObject,
  type CompletionOptions,
} from "./record-pipeline.ts";

const HEADER =
  "Cast — the players and the characters they play:\n- bram plays Doran Vale\n\nTranscript:\n";

function transcript(minutes: number): string {
  const body = Array.from({ length: minutes }, (_, minute) => {
    const h = Math.floor(minute / 60);
    const m = String(minute % 60).padStart(2, "0");
    return [
      `[${h}:${m}:00]`,
      `bram: Doran speaks with NPC ${minute} about the road ahead.`,
      `mossgrave: NPC ${minute} answers him at some length, as NPCs do.`,
    ].join("\n");
  });
  return `${HEADER}${body.join("\n")}\n`;
}

function material(text: string) {
  return { transcript: text, previous: null, world: [], corrections: [], quests: null };
}

function overflow(nCtx = 8192): APICallError {
  return new APICallError({
    message: "the request exceeds the available context size, try increasing it",
    url: "http://llama/v1/chat/completions",
    requestBodyValues: {},
    statusCode: 400,
    responseBody: JSON.stringify({
      error: {
        code: 400,
        message: "the request exceeds the available context size, try increasing it",
        type: "exceed_context_size_error",
        n_prompt_tokens: 9000,
        n_ctx: nCtx,
      },
    }),
    isRetryable: false,
  });
}

// A ledger for one part: one NPC per minute marker it read, as its own.
function partLedger(prompt: string): SessionLedger {
  const transcriptText = prompt.slice(prompt.indexOf("<transcript>"));
  const minutes = [...transcriptText.matchAll(/NPC (\d+) answers/g)].map((m) => Number(m[1]));
  return {
    events: minutes.map((minute) => ({
      at: `0:${String(minute % 60).padStart(2, "0")}:00`,
      summary: `Doran met NPC number ${minute}.`,
    })),
    entities: minutes.map((minute) => ({
      name: `NPC ${minute}`,
      kind: "npc",
      heardAs: [],
      firstSeenThisSession: true,
      note: `Met at minute ${minute}.`,
      at: `0:${String(minute % 60).padStart(2, "0")}:00`,
    })),
    loot: [],
    threads: [
      { title: "The Road", status: "advanced", note: `Through ${minutes.at(-1)}.`, at: null },
    ],
    quotes: [],
    rulings: [],
    uncertainties: [],
    leftOff: `After NPC ${minutes.at(-1)}.`,
  } as unknown as SessionLedger;
}

const LIMITS: PromptLimits = {
  contextTokens: 200_000,
  maxOutputTokens: 64_000,
  reasoningTokens: 0,
};

test("a session that fits makes one ledger call with today's prompt", async () => {
  const calls: { prompt: string; options?: CompletionOptions }[] = [];
  const complete: CompleteObject = async <T>(
    prompt: string,
    _system: string,
    _schema: unknown,
    _name: string,
    options?: CompletionOptions,
  ) => {
    calls.push({ prompt, options });
    return partLedger(prompt) as T;
  };
  const text = transcript(30);
  await createSessionLedger(material(text), complete, LIMITS);
  expect(calls).toHaveLength(1);
  expect(calls[0].prompt).toBe(
    [
      "<world_glossary>\nNone yet.\n</world_glossary>",
      "<earlier_session>\nNone. This is the first recorded session of the campaign.\n</earlier_session>",
      `<transcript>\n${text.trim()}\n</transcript>`,
    ].join("\n\n"),
  );
  expect(calls[0].options?.label).toBeUndefined();
  // The answer may use what the context has left, within the model's limit.
  expect(calls[0].options?.maxOutputTokens).toBe(64_000);
});

test("a long session is read in overlapping parts, each told what the earlier ones found", async () => {
  const prompts: string[] = [];
  const labels: (string | undefined)[] = [];
  const complete: CompleteObject = async <T>(
    prompt: string,
    _system: string,
    _schema: unknown,
    _name: string,
    options?: CompletionOptions,
  ) => {
    prompts.push(prompt);
    labels.push(options?.label);
    return partLedger(prompt) as T;
  };
  const ledger = await createSessionLedger(material(transcript(60)), complete, {
    ...LIMITS,
    chunkTokens: 1_000,
  });

  expect(prompts.length).toBeGreaterThan(2);
  expect(labels).toEqual(prompts.map((_, i) => `part ${i + 1} of ${prompts.length}`));
  for (const prompt of prompts) {
    // Every part keeps the cast legend.
    expect(prompt).toContain(`<transcript>\n${HEADER}`);
    expect(prompt).toContain("<session_part>");
  }
  expect(prompts[0]).not.toContain("<earlier_in_session>");
  expect(prompts[1]).toContain("<earlier_in_session>");
  expect(prompts[1]).toContain("- NPC 0 [npc]");
  expect(prompts[1]).toContain("- The Road (advanced)");
  expect(prompts[1]).toMatch(/Its minutes before 0:\d\d:00 repeat the end of the previous part/);

  // One entity per minute, each once, though the overlap read some twice.
  expect(ledger.entities.map((entity) => entity.name)).toEqual(
    Array.from({ length: 60 }, (_, minute) => `NPC ${minute}`),
  );
  expect(ledger.threads).toHaveLength(1);
  expect(ledger.leftOff).toBe("After NPC 59.");
});

test("a prompt refused as too long is tried once more in smaller parts", async () => {
  const sizes: number[] = [];
  let refused = false;
  const complete: CompleteObject = async <T>(prompt: string) => {
    sizes.push(estimateTokens(prompt));
    if (!refused) {
      refused = true;
      throw overflow(6_000);
    }
    return partLedger(prompt) as T;
  };
  const ledger = await createSessionLedger(material(transcript(200)), complete, {
    contextTokens: 32_768,
    maxOutputTokens: null,
    reasoningTokens: 0,
  });
  // The first try would have been one call; the retry fits the reported 6k.
  expect(sizes[0]).toBeGreaterThan(6_000);
  expect(sizes.length).toBeGreaterThan(2);
  for (const size of sizes.slice(1)) expect(size).toBeLessThan(6_000);
  expect(ledger.entities).toHaveLength(200);
});

test("a second refusal is not retried again", async () => {
  let calls = 0;
  const complete: CompleteObject = async () => {
    calls++;
    throw overflow();
  };
  await expect(createSessionLedger(material(transcript(10)), complete, LIMITS)).rejects.toThrow(
    "exceeds the available context size",
  );
  expect(calls).toBe(2);
});

test("the worker's ContextOverflowError is retried once, then goes through unchanged", async () => {
  const thrown: ContextOverflowError[] = [];
  const complete: CompleteObject = async () => {
    const error = new ContextOverflowError(
      "Home GPU/qwen",
      { contextTokens: 16_384, requestTokens: 20_000 },
      " (400): the request exceeds the available context size",
    );
    thrown.push(error);
    throw error;
  };
  const failure = await createSessionLedger(material(transcript(10)), complete, LIMITS).catch(
    (error: unknown) => error,
  );
  expect(thrown).toHaveLength(2);
  expect(failure).toBe(thrown[1]);
});

test("other failures are not retried", async () => {
  let calls = 0;
  const complete: CompleteObject = async () => {
    calls++;
    throw new Error("schema mismatch");
  };
  await expect(createSessionLedger(material(transcript(10)), complete, LIMITS)).rejects.toThrow(
    "schema mismatch",
  );
  expect(calls).toBe(1);
});

test("the recap reads the ledger and excerpts around its quotes, not the whole transcript", async () => {
  const prompts: string[] = [];
  const sections: RecapSections = {
    recap: "Doran walked.",
    leftOff: "On the road.",
    openThreads: [],
    loot: [],
    epicMoments: [],
    newFaces: [],
    rulings: [],
  };
  const complete: CompleteObject = async <T>(prompt: string) => {
    prompts.push(prompt);
    return sections as T;
  };
  const ledger = {
    ...partLedger("<transcript>NPC 1 answers"),
    quotes: [{ speaker: "NPC 20", text: "At some length.", context: "", at: "0:20:30" }],
    events: [{ at: "0:50:00", summary: "Doran camped." }],
  } as SessionLedger;
  await createRecap(material(transcript(60)), ledger, complete, LIMITS);

  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toContain("<transcript>");
  expect(prompts[0]).toContain('"leftOff": "After NPC 1."');
  const excerpt = prompts[0].slice(prompts[0].indexOf("<transcript_excerpts>"));
  expect(excerpt).toContain(HEADER);
  for (const minute of [19, 20, 21, 49, 50, 51]) expect(excerpt).toContain(`NPC ${minute} answers`);
  expect(excerpt).not.toContain("NPC 30 answers");
  expect(excerpt).toContain("[…]");
});

test("a recap that has little room gets a compact ledger", async () => {
  const prompts: string[] = [];
  const complete: CompleteObject = async <T>(prompt: string) => {
    prompts.push(prompt);
    return {
      recap: "",
      leftOff: "",
      openThreads: [],
      loot: [],
      epicMoments: [],
      newFaces: [],
      rulings: [],
    } as T;
  };
  const big = partLedger(`<transcript>${transcript(200)}`);
  await createRecap(material(transcript(200)), big, complete, {
    contextTokens: 16_000,
    maxOutputTokens: null,
    reasoningTokens: 4_096,
  });
  expect(prompts[0]).not.toContain('\n  "events"');
  expect(estimateTokens(prompts[0])).toBeLessThan(16_000);
});

function worldPage(name: string): WorldUpdate["pages"][number] {
  return {
    page: null,
    name,
    nameRevealed: false,
    kind: "npc",
    aliases: [],
    references: [],
    status: null,
    questStatus: null,
    newFacts: [],
    supersededFacts: [],
    holder: null,
    holderGone: false,
    related: [],
    openThreads: [],
    newFaces: [],
    summary: "",
  };
}

const WORLD_UPDATE: WorldUpdate = {
  pages: [],
  possibleDuplicates: [],
  nameCorrections: [],
  epicMoments: [],
};

test("a world update over more pages than one answer holds is written in batches", async () => {
  const calls: { prompt: string; options?: CompletionOptions }[] = [];
  const complete: CompleteObject = async <T>(
    prompt: string,
    _system: string,
    _schema: unknown,
    _name: string,
    options?: CompletionOptions,
  ) => {
    calls.push({ prompt, options });
    const names = /- names: (.*)/.exec(prompt)?.[1]?.split("; ") ?? [];
    return {
      ...WORLD_UPDATE,
      pages: names.map((name) => worldPage(name)),
    } as T;
  };
  const many = partLedger(`<transcript>${transcript(80)}`);
  const update = await createWorldUpdate(
    { world: [], corrections: [], cast: [], ledger: many, recap: null },
    complete,
    { ...LIMITS, reasoningTokens: 8_192 },
  );
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.map((call) => call.options?.label)).toEqual(
    calls.map((_, i) => `batch ${i + 1} of ${calls.length}`),
  );
  for (const call of calls) {
    expect(call.options?.maxOutputTokens).toBe(WORLD_OUTPUT_MAX_TOKENS + 8_192);
    expect(call.prompt).toContain("<batch>");
  }
  expect(calls[0].prompt).toContain("Report epicMoments in this call.");
  expect(calls[1].prompt).toContain("Leave epicMoments empty");
  expect(calls.at(-1)!.prompt).toContain("- quests from the ledger's threads: The Road");
  // Every entity is some batch's, once.
  expect(update.pages.map((page) => page.name)).toEqual(many.entities.map((e) => e.name));

  calls.length = 0;
  const few = partLedger(`<transcript>${transcript(5)}`);
  await createWorldUpdate(
    { world: [], corrections: [], cast: [], ledger: few, recap: null },
    complete,
    LIMITS,
  );
  expect(calls).toHaveLength(1);
  expect(calls[0].prompt).not.toContain("<batch>");
  expect(calls[0].prompt).not.toContain("<output_budget>");
});

test("a world update cut off is tried once more in smaller batches", async () => {
  const calls: { prompt: string; options?: CompletionOptions }[] = [];
  const complete: CompleteObject = async <T>(
    prompt: string,
    _system: string,
    _schema: unknown,
    _name: string,
    options?: CompletionOptions,
  ) => {
    calls.push({ prompt, options });
    if (calls.length === 1) throw new OutputTruncatedError();
    return WORLD_UPDATE as T;
  };
  const ledger = partLedger(`<transcript>${transcript(25)}`);
  await createWorldUpdate({ world: [], corrections: [], cast: [], ledger, recap: null }, complete, {
    contextTokens: 32_768,
    maxOutputTokens: null,
    reasoningTokens: 0,
  });
  expect(calls[0].options?.label).toBeUndefined();
  const labels = calls.slice(1).map((call) => call.options?.label);
  expect(labels.length).toBeGreaterThan(1);
  expect(labels).toEqual(labels.map((_, i) => `batch ${i + 1} of ${labels.length}`));
});

test("batched answers join: a page listed twice is kept once and indexes stay with their first page", () => {
  const merged = mergeWorldUpdates([
    {
      pages: [
        { ...worldPage("Venn"), openThreads: [0], newFacts: [{ text: "Lied.", at: "0:04:00" }] },
      ],
      possibleDuplicates: [{ first: "Venn", second: "Fen", reason: "Sounds alike." }],
      nameCorrections: [{ heard: "Fen", canonical: "Venn" }],
      epicMoments: [{ moment: 0, pages: ["Venn"] }],
    },
    {
      pages: [
        {
          ...worldPage("venn"),
          openThreads: [0],
          aliases: ["Fen"],
          newFacts: [{ text: "Hid.", at: "0:40:00" }],
        },
        { ...worldPage("Pell"), openThreads: [0, 1] },
      ],
      possibleDuplicates: [],
      nameCorrections: [{ heard: "fen", canonical: "Venn" }],
      epicMoments: [],
    },
  ]);
  expect(merged.pages.map((page) => page.name)).toEqual(["Venn", "Pell"]);
  expect(merged.pages[0].newFacts.map((fact) => fact.text)).toEqual(["Lied.", "Hid."]);
  expect(merged.pages[0].aliases).toEqual(["Fen"]);
  expect(merged.pages[0].openThreads).toEqual([0]);
  expect(merged.pages[1].openThreads).toEqual([1]);
  expect(merged.nameCorrections).toHaveLength(1);
  expect(merged.epicMoments).toEqual([{ moment: 0, pages: ["Venn"] }]);
});

test("recap threads no ledger thread continues go to the last batch", () => {
  const ledger = partLedger(`<transcript>${transcript(10)}`);
  const recap = {
    recap: "",
    leftOff: "",
    openThreads: [
      { title: "The Road", status: "advanced", note: "", at: null },
      { title: "An Old Debt", status: "open", note: "", at: null },
    ],
    loot: [],
    epicMoments: [],
    newFaces: [],
    rulings: [],
  } as RecapSections;
  const batches = worldBatches(ledger, recap, 4);
  expect(batches).toHaveLength(3);
  expect(batches.flatMap((batch) => batch.names)).toEqual(ledger.entities.map((e) => e.name));
  expect(batches.at(-1)!.quests).toEqual(["The Road"]);
  expect(batches.at(-1)!.openThreads).toEqual([1]);
  expect(batches[0].openThreads).toEqual([]);
});

test("outputBudget asks for fewer facts the less room there is", () => {
  expect(outputBudget(10, 10_000)).toBeNull();
  expect(outputBudget(40, 16_000)).toContain("at most 3 newFacts per page");
  expect(outputBudget(40, 4_000)).toContain("at most 1 newFacts per page");
});

test("budgets leave room for thinking and the answer", () => {
  const limits: PromptLimits = {
    contextTokens: 32_768,
    maxOutputTokens: null,
    reasoningTokens: 8_192,
  };
  // Output: what the context has left after the prompt and a margin.
  expect(maxOutputTokens(limits, 20_000)).toBe(32_768 - 20_000 - 1_024);
  expect(maxOutputTokens({ ...limits, maxOutputTokens: 4_000 }, 20_000)).toBe(4_000);
  // Unknown context: nothing is cut short beyond the model's own limit.
  expect(maxOutputTokens({ ...limits, contextTokens: null }, 20_000)).toBeUndefined();

  // A part plus its answer fits the context.
  const fixed = 5_000;
  const window = ledgerWindowTokens(limits, fixed);
  expect(fixed + window + 8_192 + 0.4 * window).toBeLessThanOrEqual(32_768);
  expect(window).toBeGreaterThan(10_000);
  // Unknown context is sized as the default.
  expect(ledgerWindowTokens({ ...limits, contextTokens: null }, fixed)).toBe(window);
  expect(DEFAULT_CONTEXT_TOKENS).toBe(32_768);
  expect(ledgerWindowTokens({ ...limits, chunkTokens: 3_000 }, fixed)).toBe(3_000);

  expect(smallerLimits(limits, null).contextTokens).toBe(Math.floor(32_768 * 0.6));
  expect(smallerLimits(limits, 8_192).contextTokens).toBe(8_192);
  expect(smallerLimits({ ...limits, chunkTokens: 3_000 }, null).chunkTokens).toBe(1_500);
});
