import { z } from "zod";
import {
  exactly,
  recapTextFields,
  replaceInField,
  setRecapField,
  wholeWords,
  type RecapChange,
} from "./recap-edits.ts";
import type { RecapSections } from "./session-notes.ts";
import {
  correctSpelling,
  countSpelling,
  spellingPattern,
  spellingReplacer,
  type SpellingFix,
} from "./spelling.ts";
import { nameKey } from "./world-links.ts";
import {
  QUEST_STATUSES,
  WORLD_PAGE_KINDS,
  slugify,
  markRemoved,
  retireName,
  uniqueNames,
  unmarkRemoved,
  type WorldFact,
  type WorldMoment,
  type WorldPageContent,
  type WorldPageKind,
} from "./world.ts";

// Hand edits to the world, asked for in chat and applied only after someone
// confirms them. An edit is a list of small changes, planned here as a pure
// function over the pages' whole revision history so the preview and the write
// are the same computation. Name, alias and fact changes rewrite every revision,
// since they correct what the world got wrong; status, holder, summary and new
// facts only change the page as it stands now.

const page = z.string().describe("The page's slug, or its exact name");
const fact = z.number().int().describe("The fact's #id on that page");

export const worldEditChangeSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("rename"),
    page,
    name: z.string(),
    keepOldName: z
      .boolean()
      .describe("Keep the old name as another name, as for a misspelling people still use"),
  }),
  z.object({ op: z.literal("setKind"), page, kind: z.enum(WORLD_PAGE_KINDS) }),
  z.object({ op: z.literal("addAlias"), page, alias: z.string() }),
  z.object({ op: z.literal("removeAlias"), page, alias: z.string() }),
  z.object({ op: z.literal("editFact"), page, fact, text: z.string() }),
  z.object({ op: z.literal("removeFact"), page, fact }),
  z.object({ op: z.literal("addFact"), page, text: z.string() }),
  z.object({ op: z.literal("setStatus"), page, status: z.string().nullable() }),
  z.object({ op: z.literal("setHolder"), page, holder: z.string().nullable() }),
  z.object({ op: z.literal("setSummary"), page, summary: z.string() }),
  z.object({
    op: z.literal("merge"),
    page: page.describe("The duplicate page, which is removed"),
    into: z.string().describe("The page that keeps its name and gains the other's facts"),
  }),
  z.object({
    op: z.literal("split"),
    page: page.describe("The page that wrongly holds two things"),
    name: z.string().describe("Name of the new page"),
    kind: z.enum(WORLD_PAGE_KINDS),
    facts: z.array(fact).describe("Facts that move to the new page"),
    aliases: z.array(z.string()).describe("Other names that move to the new page"),
    summary: z.string().describe("Two or three sentences describing the new page"),
  }),
  z.object({
    op: z.literal("editRecap"),
    session: z.string().describe("The session's id in square brackets, or its number"),
    field: z.string().describe("The recap field's id from readSession, such as recap or loot.2"),
    find: z
      .string()
      .describe("The exact words to replace, as the field has them, long enough to occur once"),
    replace: z.string(),
  }),
  z.object({
    op: z.literal("correctSpelling"),
    wrong: z.string().describe("The misspelled name, as it is written now"),
    right: z.string().describe("The right spelling"),
  }),
  z.object({
    op: z.literal("replaceInRecaps"),
    find: z
      .string()
      .describe("A name or phrase, replaced wherever it appears as whole words in any recap"),
    replace: z.string(),
  }),
]);

// A standing correction is one short sentence. The cap keeps a note from
// carrying a long block of instructions into every later prompt.
export const WORLD_EDIT_REMEMBER_MAX_LENGTH = 200;

export const worldEditSchema = z.object({
  summary: z.string().describe("One sentence describing the whole edit"),
  remember: z
    .string()
    .max(WORLD_EDIT_REMEMBER_MAX_LENGTH)
    .nullable()
    .describe(
      "A short standing note future recaps and world updates should follow so the mistake is not repeated, or null",
    ),
  changes: z.array(worldEditChangeSchema).min(1),
});

export type WorldEditChange = z.infer<typeof worldEditChangeSchema>;
export type WorldEdit = z.infer<typeof worldEditSchema>;

export interface EditRevision {
  sessionId: string;
  content: WorldPageContent;
}

export interface EditPage {
  // Null for a page this edit creates.
  id: string | null;
  slug: string;
  kind: WorldPageKind;
  createdInSessionId: string;
  // Oldest first.
  revisions: EditRevision[];
  removed: boolean;
  // For a removed page, the slug it was folded into.
  mergedInto: string | null;
  // The address a renamed page moves to; its old slug then redirects there.
  newSlug?: string;
  // The address the new name would have had, when another page has it.
  slugTaken?: string;
}

// Another page's revision that links to a page an edit removes.
export interface EditLink {
  revisionId: string;
  pageSlug: string;
  pageName: string;
  related: string[];
}

// A session's recap as an edit sees it.
export interface EditRecap {
  sessionId: string;
  sections: RecapSections;
  // The session's title, which a spelling fix corrects too.
  title?: string | null;
}

// An epic moment copied onto a page.
export interface EditMoment {
  pageId: string;
  sessionId: string;
  position: number;
  moment: WorldMoment;
}

// What one spelling fix changed, counted by place, and what still has the old
// spelling once the whole edit is applied.
export interface SpellingCorrection {
  wrong: string;
  right: string;
  // Pages whose name it corrected; each keeps the old spelling as another name.
  renamed: { from: string; to: string }[];
  // Pages with the old spelling for a name that the same edit merged, before
  // this fix, into a page with the right one.
  merged: { from: string; into: string }[];
  // Pages whose summary, facts, holder or references it corrected.
  pages: number;
  summaries: number;
  facts: number;
  // Mentions in recap text, the sessions whose recap or title changed, and
  // corrected titles.
  recapMentions: number;
  recapSessions: number;
  titles: number;
  // Epic moments copied onto pages.
  moments: number;
  // Places that still have the old spelling, such as a fact a later change in
  // the same edit wrote with it, and how often.
  left: { place: string; count: number }[];
}

export interface EditWorld {
  pages: EditPage[];
  // Every recap in the campaign, loaded only for an edit that changes recaps.
  recaps?: EditRecap[];
  // Epic moments on pages that mention a misspelling, loaded only for an edit
  // that corrects spelling. Their pages are among pages.
  moments?: EditMoment[];
  // Recaps written as one block of text, before recaps had fields, whose
  // text or title mentions a misspelling. An edit cannot change them.
  oldRecaps?: { sessionId: string; recap: string | null; title: string | null }[];
  // The name of every page in the campaign, loaded only for a spelling fix,
  // so its rename never takes a name a page not loaded already has.
  names?: { slug: string; name: string }[];
  // Every slug in the campaign, so a new page never reuses one.
  slugs: Set<string>;
  // The old slugs that redirect to a page, so a page renamed back to an old
  // name takes its old address again instead of a numbered one.
  redirects?: { slug: string; pageId: string }[];
  // Session ids in play order.
  sessionOrder: string[];
  links: EditLink[];
}

export interface PlannedEdit {
  pages: EditPage[];
  // Revision id to its new related list.
  links: Map<string, string[]>;
  // The recaps the edit changes, as they would read.
  recaps: EditRecap[];
  // Each replaced stretch of recap text, with the index of its change.
  recapChanges: (RecapChange & { change: number })[];
  // The page moments the edit changes, as they would read.
  moments: EditMoment[];
  // One for each correctSpelling change, in order.
  spelling: SpellingCorrection[];
  errors: string[];
}

// The page a removed page's rows end up on: the page it merged into, or, when
// the same edit merged that page on too (A into B, then B into C), the page
// kept at the end of the chain. Null for a page removed without a merge.
export function finalMergeTarget(pages: EditPage[], removed: EditPage): EditPage | null {
  const bySlug = new Map(pages.map((candidate) => [candidate.slug, candidate]));
  const seen = new Set<string>();
  let target = removed;
  while (target.removed && target.mergedInto && !seen.has(target.slug)) {
    seen.add(target.slug);
    const into = bySlug.get(target.mergedInto);
    if (!into) return null;
    target = into;
  }
  return target === removed || target.removed ? null : target;
}

const isQuestStatus = (status: string) => (QUEST_STATUSES as readonly string[]).includes(status);
const clone = <T>(value: T): T => structuredClone(value);
const latest = (target: EditPage) => target.revisions.at(-1)!.content;
const factTexts = (content: WorldPageContent) => content.facts.map((f) => f.text);
// What a page shows as its other names: names and references together.
const otherNames = (content: WorldPageContent) => [...content.aliases, ...content.references];

// The session a recap change names, by id or by its number as of this world,
// when that session has a recap.
function recapSessionId(world: EditWorld, ref: string): string | undefined {
  const recaps = world.recaps ?? [];
  if (recaps.some((recap) => recap.sessionId === ref)) return ref;
  const number = Number(ref.replace(/^session\s*/i, ""));
  const id = Number.isInteger(number) ? world.sessionOrder[number - 1] : undefined;
  return recaps.some((recap) => recap.sessionId === id) ? id : undefined;
}

// The edit with every session its recap changes name by number replaced by
// that session's id, so a held proposal fixes the recap it was shown for even
// if deleting a session renumbers the later ones before it is applied.
export function bindWorldEditSessions(world: EditWorld, edit: WorldEdit): WorldEdit {
  return {
    ...edit,
    changes: edit.changes.map((change) =>
      change.op === "editRecap"
        ? { ...change, session: recapSessionId(world, change.session) ?? change.session }
        : change,
    ),
  };
}

// Applies an edit's changes in order to a copy of the world. Errors name the
// change that could not be applied, so the model can correct its proposal.
export function planWorldEdit(world: EditWorld, changes: WorldEditChange[]): PlannedEdit {
  const pages = world.pages.map(clone);
  const slugs = new Set(world.slugs);
  const order = new Map(world.sessionOrder.map((id, index) => [id, index]));
  const links = new Map<string, string[]>();
  const errors: string[] = [];

  const find = (ref: string): EditPage | undefined => {
    const live = pages.filter((candidate) => !candidate.removed);
    const bySlug = live.find((candidate) => candidate.slug === ref);
    if (bySlug) return bySlug;
    const key = nameKey(ref);
    return live.find((candidate) =>
      [latest(candidate).name, ...latest(candidate).aliases].some((name) => nameKey(name) === key),
    );
  };
  const asOf = (target: EditPage, sessionId: string): WorldPageContent | null => {
    const position = order.get(sessionId) ?? -1;
    let found: WorldPageContent | null = null;
    for (const revision of target.revisions) {
      if ((order.get(revision.sessionId) ?? -1) <= position) found = revision.content;
    }
    return found;
  };
  const sortRevisions = (revisions: EditRevision[]) =>
    revisions.toSorted((a, b) => (order.get(a.sessionId) ?? 0) - (order.get(b.sessionId) ?? 0));

  const recaps = (world.recaps ?? []).map(clone);
  const changedRecaps = new Set<string>();
  const recapChanges: PlannedEdit["recapChanges"] = [];
  const moments = (world.moments ?? []).map(clone);
  const changedMoments = new Set<EditMoment>();
  const spelling: SpellingCorrection[] = [];
  // Pages a rename names, even to the name they have.
  const renamedTargets = new Set<EditPage>();
  const spellingKeys = new Set<string>();
  const findRecap = (ref: string): EditRecap | undefined => {
    const id = recapSessionId(world, ref);
    return recaps.find((recap) => recap.sessionId === id);
  };

  changes.forEach((change, index) => {
    const label = `Change ${index + 1} (${change.op})`;
    if (change.op === "editRecap") {
      const recap = findRecap(change.session);
      if (!recap) return void errors.push(`${label}: session ${change.session} has no recap.`);
      const field = recapTextFields(recap.sections).find((entry) => entry.field === change.field);
      if (!field) {
        return void errors.push(`${label}: the recap has no field "${change.field}".`);
      }
      const found = change.find ? field.text.split(change.find).length - 1 : 0;
      if (found !== 1) {
        return void errors.push(
          found
            ? `${label}: "${change.find}" appears ${found} times in ${change.field}; quote more of the sentence.`
            : `${label}: ${change.field} does not contain "${change.find}".`,
        );
      }
      const replaced = replaceInField(field.text, exactly(change.find), change.replace, {
        sessionId: recap.sessionId,
        field: field.field,
        label: field.label,
      });
      setRecapField(recap.sections, field.field, replaced.text);
      changedRecaps.add(recap.sessionId);
      recapChanges.push(...replaced.changes.map((c) => ({ ...c, change: index })));
      return;
    }
    if (change.op === "correctSpelling") {
      const fix = { wrong: change.wrong.trim(), right: change.right.trim() };
      if (!fix.wrong || !fix.right) {
        return void errors.push(`${label}: both the wrong and the right spelling are needed.`);
      }
      if (fix.wrong === fix.right) {
        return void errors.push(`${label}: "${fix.wrong}" is already spelled that way.`);
      }
      // The same fix twice in one proposal is made once.
      const key = JSON.stringify([fix.wrong, fix.right]);
      if (spellingKeys.has(key)) return;
      spellingKeys.add(key);
      const result = correctPages(pages, fix);
      const loaded = new Set(pages.map((candidate) => candidate.slug));
      const clash = result.renamed.find(
        ({ to }) =>
          pages.some(
            (other) =>
              !other.removed &&
              nameKey(latest(other).name) === nameKey(to) &&
              !result.renamedPages.has(other),
          ) ||
          (world.names ?? []).some(
            (other) => !loaded.has(other.slug) && nameKey(other.name) === nameKey(to),
          ),
      );
      if (clash) {
        return void errors.push(
          `${label}: another page is already called "${clash.to}". Merge "${clash.from}" into it first, in the same proposal.`,
        );
      }
      const touchedSessions = new Set<string>();
      let recapMentions = 0;
      let titles = 0;
      for (const recap of recaps) {
        for (const field of recapTextFields(recap.sections)) {
          const replaced = replaceInField(
            field.text,
            spellingPattern(fix),
            spellingReplacer(field.text, fix),
            { sessionId: recap.sessionId, field: field.field, label: field.label },
          );
          if (!replaced.changes.length) continue;
          setRecapField(recap.sections, field.field, replaced.text);
          recapChanges.push(...replaced.changes.map((c) => ({ ...c, change: index })));
          recapMentions += replaced.changes.length;
          touchedSessions.add(recap.sessionId);
        }
        if (recap.title) {
          const replaced = replaceInField(
            recap.title,
            spellingPattern(fix),
            spellingReplacer(recap.title, fix),
            { sessionId: recap.sessionId, field: "title", label: "Title" },
          );
          if (replaced.changes.length) {
            recap.title = replaced.text;
            recapChanges.push(...replaced.changes.map((c) => ({ ...c, change: index })));
            titles++;
            touchedSessions.add(recap.sessionId);
          }
        }
      }
      for (const id of touchedSessions) changedRecaps.add(id);
      let momentCount = 0;
      for (const entry of moments) {
        const fixed = correctMoment(entry.moment, fix);
        if (!fixed) continue;
        entry.moment = fixed;
        changedMoments.add(entry);
        momentCount++;
      }
      const { renamedPages: _, ...counts } = result;
      // A page merged away earlier in the edit, as the clash check advises,
      // took the old spelling with it as another name of the page kept.
      const merged = pages.flatMap((other) => {
        const into = other.removed ? finalMergeTarget(pages, other) : null;
        return into && correctSpelling(latest(other).name, fix).count
          ? [{ from: latest(other).name, into: latest(into).name }]
          : [];
      });
      if (
        !counts.renamed.length &&
        !merged.length &&
        !counts.pages &&
        !recapMentions &&
        !titles &&
        !momentCount
      ) {
        return void errors.push(`${label}: no page, recap or epic moment says "${fix.wrong}".`);
      }
      spelling.push({
        ...fix,
        ...counts,
        merged,
        recapMentions,
        recapSessions: touchedSessions.size,
        titles,
        moments: momentCount,
        left: [],
      });
      return;
    }
    if (change.op === "replaceInRecaps") {
      const phrase = change.find.trim();
      if (!phrase) return void errors.push(`${label}: there is nothing to find.`);
      let count = 0;
      for (const recap of recaps) {
        for (const field of recapTextFields(recap.sections)) {
          const replaced = replaceInField(field.text, wholeWords(phrase), change.replace, {
            sessionId: recap.sessionId,
            field: field.field,
            label: field.label,
          });
          if (!replaced.changes.length) continue;
          setRecapField(recap.sections, field.field, replaced.text);
          changedRecaps.add(recap.sessionId);
          recapChanges.push(...replaced.changes.map((c) => ({ ...c, change: index })));
          count += replaced.changes.length;
        }
      }
      if (!count) errors.push(`${label}: no recap mentions "${phrase}".`);
      return;
    }
    const target = find(change.page);
    if (!target) {
      errors.push(`${label}: no page is called "${change.page}".`);
      return;
    }
    const all = target.revisions.map((revision) => revision.content);
    const now = latest(target);

    switch (change.op) {
      case "rename": {
        const name = change.name.trim();
        if (!name) return void errors.push(`${label}: the new name is empty.`);
        renamedTargets.add(target);
        for (const content of all) {
          const previous = content.name;
          content.name = name;
          content.aliases = uniqueNames(
            change.keepOldName ? [previous, ...content.aliases] : content.aliases,
            name,
          );
          // A dropped name stays dropped, so a later session never renames the
          // page back to it.
          if (!change.keepOldName) markRemoved(content, { names: [previous] });
          unmarkRemoved(content, { names: [name] });
          // A person's name wins over later sessions, even when they keep
          // the old one as another name.
          if (nameKey(previous) !== nameKey(name)) retireName(content, previous, name);
        }
        return;
      }
      case "setKind":
        target.kind = change.kind;
        return;
      case "addAlias": {
        // A person naming it makes a reference a name again.
        const key = nameKey(change.alias);
        for (const content of all) {
          content.aliases = uniqueNames([...content.aliases, change.alias], content.name);
          content.references = content.references.filter((ref) => nameKey(ref) !== key);
          unmarkRemoved(content, { names: [change.alias] });
        }
        return;
      }
      case "removeAlias": {
        const key = nameKey(change.alias);
        const named = (content: WorldPageContent) =>
          [...content.aliases, ...content.references].some((alias) => nameKey(alias) === key);
        if (!all.some(named)) {
          return void errors.push(`${label}: ${now.name} has no other name "${change.alias}".`);
        }
        for (const content of all) {
          content.aliases = content.aliases.filter((alias) => nameKey(alias) !== key);
          content.references = content.references.filter((ref) => nameKey(ref) !== key);
          markRemoved(content, { names: [change.alias] });
        }
        return;
      }
      case "editFact":
      case "removeFact": {
        if (!all.some((content) => content.facts.some((f) => f.id === change.fact))) {
          return void errors.push(`${label}: ${now.name} has no fact #${change.fact}.`);
        }
        for (const content of all) {
          // The old wording stays out too, or the next session that reports
          // it would add it back beside the correction.
          const old = content.facts.find((f) => f.id === change.fact);
          if (old) markRemoved(content, { facts: [old.text] });
          content.facts =
            change.op === "editFact"
              ? content.facts.map((f) => (f.id === change.fact ? { ...f, text: change.text } : f))
              : content.facts.filter((f) => f.id !== change.fact);
          if (change.op === "editFact") unmarkRemoved(content, { facts: [change.text] });
        }
        return;
      }
      case "addFact": {
        const revision = target.revisions.at(-1)!;
        const nextId = Math.max(0, ...all.flatMap((content) => content.facts.map((f) => f.id))) + 1;
        for (const content of all) unmarkRemoved(content, { facts: [change.text] });
        revision.content.facts.push({
          id: nextId,
          text: change.text,
          sessionId: revision.sessionId,
          at: null,
          supersededIn: null,
        });
        return;
      }
      case "setStatus": {
        const status = change.status?.trim().toLowerCase() || null;
        if (target.kind === "quest" && status !== null && !isQuestStatus(status)) {
          return void errors.push(
            `${label}: a quest's status is ${QUEST_STATUSES.join(" or ")}, not "${status}".`,
          );
        }
        now.status = status;
        return;
      }
      case "setHolder":
        now.holder = change.holder?.trim() || null;
        return;
      case "setSummary":
        now.summary = change.summary.trim();
        return;
      case "merge": {
        const into = find(change.into);
        if (!into) return void errors.push(`${label}: no page is called "${change.into}".`);
        if (into === target) return void errors.push(`${label}: a page cannot merge into itself.`);
        const offset = Math.max(
          0,
          ...into.revisions.flatMap((revision) => revision.content.facts.map((f) => f.id)),
        );
        const sessions = [
          ...new Set(
            [...target.revisions, ...into.revisions].map((revision) => revision.sessionId),
          ),
        ];
        into.revisions = sortRevisions(
          sessions.map((sessionId) => {
            const from = asOf(target, sessionId);
            const base: WorldPageContent = clone(asOf(into, sessionId)) ?? {
              version: 1,
              name: latest(into).name,
              aliases: [],
              references: [],
              status: from?.status ?? null,
              summary: from?.summary ?? "",
              facts: [],
              holder: from?.holder ?? null,
              related: [],
            };
            if (from) {
              base.facts = [
                ...base.facts,
                ...from.facts.map((f): WorldFact => ({ ...f, id: f.id + offset })),
              ];
              base.aliases = uniqueNames([...base.aliases, from.name, ...from.aliases], base.name);
              base.references = uniqueNames(
                [...base.references, ...from.references],
                base.name,
              ).filter((ref) => !base.aliases.some((alias) => nameKey(alias) === nameKey(ref)));
              base.related = [...new Set([...base.related, ...from.related])].filter(
                (slug) => slug !== target.slug && slug !== into.slug,
              );
              if (from.removed) markRemoved(base, from.removed);
              const retired = uniqueNames(
                [...(base.retired ?? []), ...(from.retired ?? [])],
                base.name,
              );
              if (retired.length) base.retired = retired;
            }
            return { sessionId, content: base };
          }),
        );
        if (
          (order.get(target.createdInSessionId) ?? 0) < (order.get(into.createdInSessionId) ?? 0)
        ) {
          into.createdInSessionId = target.createdInSessionId;
        }
        target.removed = true;
        target.mergedInto = into.slug;
        const relink = (related: string[], self: string) =>
          [...new Set(related.map((slug) => (slug === target.slug ? into.slug : slug)))].filter(
            (slug) => slug !== self,
          );
        for (const other of pages) {
          if (other.removed) continue;
          for (const revision of other.revisions) {
            revision.content.related = relink(revision.content.related, other.slug);
          }
        }
        for (const link of world.links) {
          if (!link.related.includes(target.slug)) continue;
          links.set(
            link.revisionId,
            relink(links.get(link.revisionId) ?? link.related, link.pageSlug),
          );
        }
        return;
      }
      case "split": {
        const name = change.name.trim();
        if (!name) return void errors.push(`${label}: the new page has no name.`);
        const moving = new Set(change.facts);
        const missing = change.facts.filter(
          (id) => !all.some((content) => content.facts.some((f) => f.id === id)),
        );
        if (missing.length) {
          return void errors.push(
            `${label}: ${now.name} has no fact ${missing.map((id) => `#${id}`).join(", ")}.`,
          );
        }
        const base = slugify(name);
        let slug = base;
        for (let n = 2; slugs.has(slug); n++) slug = `${base}-${n}`;
        slugs.add(slug);

        const renumber = new Map([...moving].toSorted((a, b) => a - b).map((id, i) => [id, i + 1]));
        const movedNames = new Set(change.aliases.map(nameKey));
        const revisions: EditRevision[] = [];
        for (const revision of target.revisions) {
          const moved = revision.content.facts.filter((f) => moving.has(f.id));
          revision.content.facts = revision.content.facts.filter((f) => !moving.has(f.id));
          revision.content.aliases = revision.content.aliases.filter(
            (alias) => !movedNames.has(nameKey(alias)) && nameKey(alias) !== nameKey(name),
          );
          revision.content.references = revision.content.references.filter(
            (ref) => !movedNames.has(nameKey(ref)) && nameKey(ref) !== nameKey(name),
          );
          if (!moved.length) continue;
          revisions.push({
            sessionId: revision.sessionId,
            content: {
              version: 1,
              name,
              aliases: uniqueNames(change.aliases, name),
              references: [],
              status: null,
              summary: change.summary.trim(),
              facts: moved.map((f) => ({ ...f, id: renumber.get(f.id)! })),
              holder: null,
              related: [target.slug],
            },
          });
        }
        if (!revisions.length) {
          revisions.push({
            sessionId: target.revisions.at(-1)!.sessionId,
            content: {
              version: 1,
              name,
              aliases: uniqueNames(change.aliases, name),
              references: [],
              status: null,
              summary: change.summary.trim(),
              facts: [],
              holder: null,
              related: [target.slug],
            },
          });
        }
        latest(target).related = [...new Set([...latest(target).related, slug])];
        pages.push({
          id: null,
          slug,
          kind: change.kind,
          createdInSessionId: revisions[0].sessionId,
          revisions,
          removed: false,
          mergedInto: null,
        });
        return;
      }
    }
  });

  moveRenamedPages(world, pages, slugs, renamedTargets);

  // What still has an old spelling once every change is in: a later change in
  // the same edit can write it again, and old block recaps cannot change.
  for (const correction of spelling) {
    correction.left = spellingLeft(pages, recaps, moments, world.oldRecaps ?? [], correction);
  }

  return {
    pages,
    links,
    recaps: recaps.filter((recap) => changedRecaps.has(recap.sessionId)),
    recapChanges,
    moments: moments.filter((entry) => changedMoments.has(entry)),
    spelling,
    errors,
  };
}

// Gives every page the edit renamed the address of its new name, so the
// corrected address works and the old one redirects to it. An address another
// page has, or that redirects to another page, is never taken: the page gets
// the next free numbered one, as a new page would. An old address of the same
// page is taken back, as when a rename is reversed, and so is the address of a
// page the same edit merges into it, with the old addresses leading there.
// A page renamed to the name it already has takes its name's address when it
// is free, so a page left at a numbered one can move.
function moveRenamedPages(
  world: EditWorld,
  pages: EditPage[],
  slugs: Set<string>,
  renamedTargets: Set<EditPage>,
) {
  const before = new Map(world.pages.map((candidate) => [candidate.slug, latest(candidate).name]));
  for (const target of pages) {
    if (target.removed || target.id === null) continue;
    const was = before.get(target.slug);
    const name = latest(target).name;
    if (was === undefined) continue;
    if (nameKey(was) === nameKey(name) && !renamedTargets.has(target)) continue;
    const base = slugify(name);
    if (base === target.slug) continue;
    const folded = pages.filter(
      (other) => other.removed && other.id !== null && finalMergeTarget(pages, other) === target,
    );
    const foldedIds = new Set([target.id, ...folded.map((other) => other.id)]);
    const own = new Set([
      ...folded.map((other) => other.slug),
      ...(world.redirects ?? [])
        .filter((redirect) => foldedIds.has(redirect.pageId))
        .map((redirect) => redirect.slug),
    ]);
    const free = (slug: string) => slug === target.slug || own.has(slug) || !slugs.has(slug);
    let slug = base;
    for (let n = 2; !free(slug); n++) slug = `${base}-${n}`;
    if (slug === target.slug) continue;
    slugs.add(slug);
    target.newSlug = slug;
    if (slug !== base) target.slugTaken = base;
  }
}

// Corrects a spelling on every page, through each page's whole history: its
// name (keeping the old one as another name), summary, facts, holder and
// references. Other names are left alone, since they list how people say it.
function correctPages(pages: EditPage[], fix: SpellingFix) {
  const renamed: { from: string; to: string }[] = [];
  const renamedPages = new Set<EditPage>();
  let touched = 0;
  let summaries = 0;
  let facts = 0;
  for (const target of pages) {
    if (target.removed) continue;
    const before = latest(target).name;
    let changed = false;
    const changedFacts = new Set<number>();
    let changedSummary = false;
    for (const { content } of target.revisions) {
      const previous = content.name;
      const name = correctSpelling(previous, fix);
      if (name.count) {
        content.name = name.text;
        content.aliases = uniqueNames([previous, ...content.aliases], name.text);
        unmarkRemoved(content, { names: [previous, name.text] });
        if (nameKey(previous) !== nameKey(name.text)) retireName(content, previous, name.text);
      }
      const summary = correctSpelling(content.summary, fix);
      if (summary.count) {
        content.summary = summary.text;
        changedSummary = true;
      }
      if (content.holder) {
        const holder = correctSpelling(content.holder, fix);
        if (holder.count) {
          content.holder = holder.text;
          changed = true;
        }
      }
      const references = content.references.map((ref) => correctSpelling(ref, fix));
      if (references.some((ref) => ref.count)) {
        content.references = uniqueNames(
          references.map((ref) => ref.text),
          content.name,
        );
        changed = true;
      }
      content.facts = content.facts.map((f) => {
        const text = correctSpelling(f.text, fix);
        if (!text.count) return f;
        // The old wording stays out, as for any reworded fact, so the next
        // session that reports it does not add it back.
        markRemoved(content, { facts: [f.text] });
        unmarkRemoved(content, { facts: [text.text] });
        changedFacts.add(f.id);
        return { ...f, text: text.text };
      });
    }
    const after = latest(target).name;
    if (after !== before) {
      renamed.push({ from: before, to: after });
      renamedPages.add(target);
    }
    if (changedSummary) summaries++;
    facts += changedFacts.size;
    if (changed || changedSummary || changedFacts.size) touched++;
  }
  return { renamed, renamedPages, pages: touched, summaries, facts };
}

function correctMoment(moment: WorldMoment, fix: SpellingFix): WorldMoment | null {
  const description = correctSpelling(moment.description, fix);
  const quote = moment.quote ? correctSpelling(moment.quote, fix) : null;
  const speaker = moment.speaker ? correctSpelling(moment.speaker, fix) : null;
  if (!description.count && !quote?.count && !speaker?.count) return null;
  return {
    ...moment,
    description: description.text,
    quote: quote?.text ?? moment.quote,
    speaker: speaker?.text ?? moment.speaker,
  };
}

function spellingLeft(
  pages: EditPage[],
  recaps: EditRecap[],
  moments: EditMoment[],
  oldRecaps: NonNullable<EditWorld["oldRecaps"]>,
  fix: SpellingFix,
): SpellingCorrection["left"] {
  const count = (texts: (string | null | undefined)[]) =>
    texts.reduce((sum, text) => sum + (text ? countSpelling(text, fix) : 0), 0);
  const live = pages.filter((p) => !p.removed).map(latest);
  const places: SpellingCorrection["left"] = [
    { place: "page names", count: count(live.map((content) => content.name)) },
    { place: "page summaries", count: count(live.map((content) => content.summary)) },
    {
      place: "facts",
      count: count(live.flatMap((content) => content.facts.map((f) => f.text))),
    },
    { place: "loot holders", count: count(live.map((content) => content.holder)) },
    {
      place: "descriptions pages are referred to by",
      count: count(live.flatMap((content) => content.references)),
    },
    {
      place: "recaps",
      count: count([
        ...recaps.flatMap((recap) => recapTextFields(recap.sections).map((f) => f.text)),
        ...recaps.map((recap) => recap.title),
      ]),
    },
    {
      place: "epic moments on pages",
      count: count(
        moments.flatMap(({ moment }) => [moment.description, moment.quote, moment.speaker]),
      ),
    },
    {
      place: "older recaps written before recaps had sections",
      count: count(oldRecaps.map((recap) => recap.recap)),
    },
    {
      place: "titles of those older recaps",
      count: count(oldRecaps.map((recap) => recap.title)),
    },
  ];
  return places.filter((entry) => entry.count > 0);
}

// What the confirmation card shows for one page: each changed field as the
// values it loses and gains.
export interface WorldEditRow {
  label: string;
  removed: string[];
  added: string[];
}

export interface WorldEditPagePreview {
  slug: string;
  name: string;
  kind: WorldPageKind;
  change: "new" | "edited" | "removed";
  // For a removed page, the name of the page it was folded into.
  mergedInto: string | null;
  // The first session whose version of the page changes.
  fromSessionId: string | null;
  rows: WorldEditRow[];
  // The address a renamed page moves to, and the one its new name would have
  // had when another page has that; see moveRenamedPages.
  newSlug?: string;
  slugTaken?: string;
}

// The recap text one group of changes replaces: one session's fixes, or one
// name replaced across every recap.
export interface WorldEditRecapPreview {
  // For a name replaced across recaps, what it replaces; null for one
  // session's fixes.
  find: string | null;
  replace: string | null;
  sessionIds: string[];
  rows: RecapChange[];
}

export interface WorldEditPreview {
  summary: string;
  remember: string | null;
  changes: WorldEditChange[];
  errors: string[];
  // What each spelling fix changes, counted by place.
  spelling: SpellingCorrection[];
  recaps: WorldEditRecapPreview[];
  pages: WorldEditPagePreview[];
  // Other pages whose links move to the page a merge keeps.
  relinked: string[];
  fromSessionId: string | null;
}

// A page's address within its campaign, as the card shows it.
const worldPath = (slug: string) => `/world/${slug}`;

function listDiff(label: string, before: string[], after: string[]): WorldEditRow | null {
  const removed = before.filter((value) => !after.includes(value));
  const added = after.filter((value) => !before.includes(value));
  return removed.length || added.length ? { label, removed, added } : null;
}

function valueDiff(
  label: string,
  before: string | null,
  after: string | null,
): WorldEditRow | null {
  if ((before ?? "") === (after ?? "")) return null;
  return { label, removed: before ? [before] : [], added: after ? [after] : [] };
}

export function previewWorldEdit(
  world: EditWorld,
  edit: WorldEdit,
  planned: PlannedEdit,
): WorldEditPreview {
  const order = new Map(world.sessionOrder.map((id, index) => [id, index]));
  const earliest = (ids: (string | null)[]) =>
    ids
      .filter((id): id is string => id !== null)
      .toSorted((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0))[0] ?? null;
  const original = new Map(world.pages.map((p) => [p.slug, p]));
  const names = new Map(planned.pages.map((p) => [p.slug, p.revisions.at(-1)!.content.name]));

  const pages: WorldEditPagePreview[] = [];
  for (const after of planned.pages) {
    const before = original.get(after.slug);
    const now = after.revisions.at(-1)!.content;
    if (!before) {
      pages.push({
        slug: after.slug,
        name: now.name,
        kind: after.kind,
        change: "new",
        mergedInto: null,
        fromSessionId: after.createdInSessionId,
        rows: [
          listDiff("Other names", [], otherNames(now)),
          listDiff(
            "Facts",
            [],
            now.facts.map((f) => f.text),
          ),
          valueDiff("Summary", null, now.summary || null),
        ].filter((row): row is WorldEditRow => row !== null),
      });
      continue;
    }
    const was = before.revisions.at(-1)!.content;
    if (after.removed) {
      pages.push({
        slug: after.slug,
        name: was.name,
        kind: before.kind,
        change: "removed",
        mergedInto: after.mergedInto ? (names.get(after.mergedInto) ?? after.mergedInto) : null,
        fromSessionId: before.createdInSessionId,
        rows: [],
      });
      continue;
    }
    const changedFrom = earliest(
      after.revisions
        .filter((revision) => {
          const old = before.revisions.find((r) => r.sessionId === revision.sessionId);
          return !old || JSON.stringify(old.content) !== JSON.stringify(revision.content);
        })
        .map((revision) => revision.sessionId),
    );
    const rows = [
      valueDiff("Name", was.name, now.name),
      valueDiff("Kind", before.kind, after.kind),
      listDiff("Other names", otherNames(was), otherNames(now)),
      listDiff("Facts", factTexts(was), factTexts(now)),
      valueDiff("Status", was.status, now.status),
      valueDiff("Holder", was.holder, now.holder),
      valueDiff("Summary", was.summary, now.summary),
      after.newSlug ? valueDiff("Address", worldPath(after.slug), worldPath(after.newSlug)) : null,
    ].filter((row): row is WorldEditRow => row !== null);
    if (!rows.length && !changedFrom) continue;
    pages.push({
      slug: after.slug,
      name: now.name,
      kind: after.kind,
      change: "edited",
      mergedInto: null,
      fromSessionId: changedFrom,
      rows,
      ...(after.newSlug ? { newSlug: after.newSlug } : {}),
      ...(after.slugTaken ? { slugTaken: after.slugTaken } : {}),
    });
  }

  const recaps: WorldEditRecapPreview[] = [];
  for (const row of planned.recapChanges) {
    const change = edit.changes[row.change];
    const bulk =
      change?.op === "replaceInRecaps"
        ? change
        : change?.op === "correctSpelling"
          ? { find: change.wrong.trim(), replace: change.right.trim() }
          : null;
    let group = recaps.find((candidate) =>
      bulk
        ? candidate.find === bulk.find && candidate.replace === bulk.replace
        : candidate.find === null && candidate.sessionIds[0] === row.sessionId,
    );
    if (!group) {
      group = {
        find: bulk?.find ?? null,
        replace: bulk?.replace ?? null,
        sessionIds: [],
        rows: [],
      };
      recaps.push(group);
    }
    if (!group.sessionIds.includes(row.sessionId)) group.sessionIds.push(row.sessionId);
    const { change: _, ...shown } = row;
    group.rows.push(shown);
  }
  for (const group of recaps) {
    group.sessionIds.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    group.rows.sort((a, b) => (order.get(a.sessionId) ?? 0) - (order.get(b.sessionId) ?? 0));
  }

  const relinked = [
    ...new Set(
      world.links.filter((link) => planned.links.has(link.revisionId)).map((link) => link.pageName),
    ),
  ];
  return {
    summary: edit.summary,
    remember: edit.remember?.trim() || spellingNote(edit.changes),
    changes: edit.changes,
    errors: planned.errors,
    spelling: planned.spelling,
    recaps,
    pages,
    relinked,
    fromSessionId: earliest([
      ...pages.map((p) => p.fromSessionId),
      ...recaps.flatMap((group) => group.sessionIds),
    ]),
  };
}

// The note Libby keeps for later sessions when a spelling fix comes without
// one, so the next recap and world update spell the names right too.
export function spellingNote(changes: WorldEditChange[]): string | null {
  const fixes = [
    ...new Set(
      changes.flatMap((change) =>
        change.op === "correctSpelling" && change.wrong.trim() && change.right.trim()
          ? [`"${change.right.trim()}", not "${change.wrong.trim()}"`]
          : [],
      ),
    ),
  ];
  let note: string | null = null;
  for (let count = fixes.length; count > 0 && !note; count--) {
    const candidate = `Spell ${fixes.slice(0, count).join("; ")}.`;
    if (candidate.length <= WORLD_EDIT_REMEMBER_MAX_LENGTH) note = candidate;
  }
  return note;
}

const mentions = (count: number) => plural(count, "mention");

// What a spelling fix would do, or did, in Libby's words, counted by place,
// with whatever still has the old spelling.
export function describeSpellingCorrection(correction: SpellingCorrection, done: boolean): string {
  const { wrong, right } = correction;
  const changed: string[] = [];
  for (const { from, to } of correction.renamed) {
    changed.push(`renamed ${from} to ${to}, keeping "${from}" as another name`);
  }
  for (const { from, into } of correction.merged) {
    changed.push(`kept "${from}" as another name of ${into}, which it merges into`);
  }
  const pageParts = [
    correction.summaries ? plural(correction.summaries, "summary", "summaries") : null,
    correction.facts ? plural(correction.facts, "fact") : null,
  ].filter((part) => part !== null);
  if (pageParts.length || correction.pages) {
    changed.push(
      `${pageParts.join(" and ") || "other details"} on ${plural(correction.pages, "page")}`,
    );
  }
  if (correction.recapMentions) {
    changed.push(
      `${mentions(correction.recapMentions)} in ${plural(correction.recapSessions, "session recap")}`,
    );
  }
  if (correction.titles) changed.push(plural(correction.titles, "session title"));
  if (correction.moments) changed.push(plural(correction.moments, "epic moment") + " on pages");
  const list =
    changed.length > 1
      ? `${changed.slice(0, -1).join("; ")}; and ${changed.at(-1)}`
      : (changed[0] ?? "nothing");
  const left = correction.left.length
    ? ` Still spelled "${wrong}": ${correction.left
        .map((entry) => `${mentions(entry.count)} in ${entry.place}`)
        .join(", ")}.`
    : ` Nothing in the wiki or recaps ${done ? "is" : "would be"} left with "${wrong}".`;
  return done
    ? `I corrected "${wrong}" to "${right}": ${list}. Detailed Records and World changes show "${right}" too; transcripts keep what was said.${left}`
    : `"${wrong}" → "${right}" would change: ${list}. Detailed Records and World changes would show "${right}" too; transcripts keep what was said.${left}`;
}

// How long a proposal Libby made can still be applied. The card is shown in
// the chat it was made in; a day covers any reasonable pause before applying.
// Compared in SQL against the database's own now(), the same clock that
// stamped the proposal.
export const WORLD_EDIT_PROPOSAL_TTL_SECONDS = 24 * 60 * 60;

// A held proposal as the apply step reads it. applied and expired are worked
// out by the database, so only its clock is involved.
export interface WorldEditProposalState {
  campaignId: string;
  userId: string;
  applied: boolean;
  expired: boolean;
}

export interface WorldEditProposalRefusal {
  status: 404 | 409;
  message: string;
}

// Why a held proposal cannot be applied by this person in this campaign, or
// null when it can. The lookup is already scoped to the campaign and person;
// the same checks here are a backstop. A proposal made for someone else, or in
// another campaign, reads as missing so its existence is not revealed.
export function worldEditProposalRefusal(
  proposal: WorldEditProposalState | undefined,
  request: { campaignId: string; userId: string },
): WorldEditProposalRefusal | null {
  if (
    !proposal ||
    proposal.campaignId !== request.campaignId ||
    proposal.userId !== request.userId
  ) {
    return { status: 404, message: "That proposal was not found. Ask Libby again." };
  }
  if (proposal.applied) {
    return { status: 409, message: "That proposal was already applied." };
  }
  if (proposal.expired) {
    return { status: 409, message: "That proposal has expired. Ask Libby again." };
  }
  return null;
}

// What an applied edit did to one page, kept on the edit so the page's
// history can say so long after the preview is gone. Pages are named by id,
// since a rename or merge changes their slug.
export interface WorldEditPageRecord {
  pageId: string;
  change: "new" | "edited" | "removed";
  // For a removed page, the name of the page it was folded into.
  mergedInto: string | null;
  // Names of the pages this edit folded into this one.
  merged: string[];
  rows: WorldEditRow[];
}

// The pages an applied edit touched and what it did to each, from its plan
// and preview. ids maps every page's slug, old and new, to its row id.
export function worldEditPageRecords(
  planned: PlannedEdit,
  preview: WorldEditPreview,
  ids: Map<string, string>,
): WorldEditPageRecord[] {
  const mergedInto = new Map(
    planned.pages.flatMap((candidate) =>
      candidate.removed && candidate.mergedInto
        ? [[candidate.slug, candidate.mergedInto] as const]
        : [],
    ),
  );
  return preview.pages.flatMap((touched) => {
    const pageId = ids.get(touched.slug);
    if (!pageId) return [];
    return [
      {
        pageId,
        change: touched.change,
        mergedInto: touched.mergedInto,
        merged: preview.pages
          .filter(
            (other) => other.change === "removed" && mergedInto.get(other.slug) === touched.slug,
          )
          .map((other) => other.name),
        rows: touched.rows,
      },
    ];
  });
}

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count} ${count === 1 ? one : many}`;

// What an edit did to a page, as what the member did, such as "renamed Marla
// Ven to Marla Venn, changed 1 fact". self names the page where "this page"
// would be unclear, such as on the page it later merged into.
export function describeWorldEditPage(
  record: Pick<WorldEditPageRecord, "change" | "mergedInto" | "merged" | "rows">,
  remembered: boolean,
  self = "this page",
): string {
  const parts: string[] = [];
  if (record.change === "new") parts.push(`created ${self}`);
  if (record.change === "removed") {
    parts.push(record.mergedInto ? `merged ${self} into ${record.mergedInto}` : `removed ${self}`);
  }
  for (const name of record.merged) parts.push(`merged ${name} into ${self}`);
  if (record.change === "edited") {
    for (const row of record.rows) {
      const was = row.removed[0];
      const now = row.added[0];
      switch (row.label) {
        case "Name":
          parts.push(was && now ? `renamed ${was} to ${now}` : `renamed to ${now ?? "nothing"}`);
          break;
        case "Kind":
          parts.push(`changed the kind to ${now}`);
          break;
        case "Status":
          parts.push(now ? `set the status to ${now}` : "cleared the status");
          break;
        case "Holder":
          parts.push(now ? `set the holder to ${now}` : "cleared the holder");
          break;
        case "Summary":
          parts.push("rewrote the summary");
          break;
        case "Other names":
          {
            // A merged page's name comes along with it, which "merged" says.
            const added = row.added.filter((name) => !record.merged.includes(name));
            if (added.length) parts.push(`added ${added.join(", ")} as another name`);
          }
          if (row.removed.length) parts.push(`removed ${row.removed.join(", ")} as a name`);
          break;
        case "Facts": {
          // A fact reworded shows as one removed and one added.
          const changed = Math.min(row.added.length, row.removed.length);
          const added = row.added.length - changed;
          const removed = row.removed.length - changed;
          if (changed) parts.push(`changed ${plural(changed, "fact")}`);
          if (added) parts.push(`added ${plural(added, "fact")}`);
          if (removed) parts.push(`removed ${plural(removed, "fact")}`);
          break;
        }
      }
    }
  }
  if (remembered) parts.push("added a note for Libby to remember");
  return parts.join(", ") || `corrected ${self}`;
}

// One line in a page's history for a hand edit: when it was applied, and
// again when it was undone.
export interface WorldPageEditEntry {
  editId: string;
  // The page the edit touched: this page, or one since merged into it.
  pageId: string;
  action: "applied" | "undone";
  at: Date;
  // The member's display name, or null if they have since left Libby.
  by: string | null;
  // The line as the history shows it, such as "Lyra renamed Marla Ven to
  // Marla Venn" or "Lyra undid the edit that renamed Marla Ven to Marla Venn".
  text: string;
}

// A page merged into the one whose history is shown, as it was named when
// the merge removed it.
export interface WorldPageMergedAway {
  name: string;
  // The page it merged into, as named then. It may itself have merged on.
  mergedInto: string;
  // The edit that merged it.
  editId: string;
}

export interface WorldPageEditRow {
  editId: string;
  createdAt: Date;
  appliedBy: string | null;
  undoneAt: Date | null;
  undoneBy: string | null;
  remembered: boolean;
  record: WorldEditPageRecord;
  // Set when the record is on a page since merged into this one.
  mergedAway: WorldPageMergedAway | null;
}

// The history entries hand edits left on a page, and on the pages merged into
// it, oldest first. An edit on a merged page says which page it was on. The
// edit that merged a page away is told once, by the page it merged into. When
// one edit merged a page into another that it then merged on, as A into B and
// B into C, the merged page B still tells what was merged into it: C's entry
// says B merged into it, and B's says A merged into B.
export function worldPageEditEntries(rows: WorldPageEditRow[]): WorldPageEditEntry[] {
  const entries = rows.flatMap((row): (WorldPageEditEntry & { carried: boolean })[] => {
    const away = row.mergedAway;
    const carried =
      away !== null &&
      away.editId === row.editId &&
      rows.some((other) => other.editId === row.editId && other !== row);
    let note: string;
    if (carried) {
      // The merge that removed this page is told by the page it went into;
      // only the pages merged into it on the way are left to tell.
      if (!row.record.merged.length) return [];
      note = row.record.merged.map((name) => `merged ${name} into ${away.name}`).join(", ");
    } else {
      note =
        describeWorldEditPage(row.record, row.remembered, away?.name) +
        (away ? ` (on ${away.name}, before it merged into ${away.mergedInto})` : "");
    }
    const applied = {
      editId: row.editId,
      pageId: row.record.pageId,
      action: "applied" as const,
      at: row.createdAt,
      by: row.appliedBy,
      text: `${row.appliedBy ?? "A former member"} ${note}`,
      carried,
    };
    if (!row.undoneAt) return [applied];
    return [
      applied,
      {
        editId: row.editId,
        pageId: row.record.pageId,
        action: "undone",
        at: row.undoneAt,
        by: row.undoneBy,
        text: `${row.undoneBy ?? "A former member"} undid the edit that ${note}`,
        carried,
      },
    ];
  });
  // Within one edit, a merge on the way comes before the merge it led into.
  return entries
    .toSorted((a, b) => a.at.getTime() - b.at.getTime() || Number(b.carried) - Number(a.carried))
    .map(({ carried: _, ...entry }) => entry);
}

// One line of a page's history: a session's revision or a hand edit.
export type WorldPageHistoryItem<Revision> =
  | { revision: Revision; edit: null }
  | { revision: null; edit: WorldPageEditEntry };

// A page's session revisions and hand edits in the order they happened.
// Revisions stay in session order, each placed at writtenAt, when its
// session's world update wrote it, so an edit made while a session was still
// running comes before that session's entry. At the same instant the session
// comes first. Edits keep their order, so an undo follows its edit.
export function worldPageTimeline<Revision extends { writtenAt: Date }>(
  revisions: Revision[],
  edits: WorldPageEditEntry[],
): WorldPageHistoryItem<Revision>[] {
  const pending = edits.toSorted((a, b) => a.at.getTime() - b.at.getTime());
  const items: WorldPageHistoryItem<Revision>[] = [];
  let next = 0;
  for (const revision of revisions) {
    while (next < pending.length && pending[next].at < revision.writtenAt) {
      items.push({ revision: null, edit: pending[next++] });
    }
    items.push({ revision, edit: null });
  }
  for (const edit of pending.slice(next)) items.push({ revision: null, edit });
  return items;
}
