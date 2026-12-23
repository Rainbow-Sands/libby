// Checks on Ask Libby's answers to a fixture's questions (ask.ts). Like the
// recap checks, none of them call a model, so a saved run can be re-scored
// after a check changes.

import { formatElapsed, parseElapsed } from "@rainbot/db";
import { parseTime } from "../chat/campaign-search.ts";
import { isQualified, sentences, type CheckResult, type CheckStatus } from "./checks.ts";
import type { AskQuestion } from "./fixtures.ts";
import type { Scorecard } from "./checks.ts";

// One answer as ask.ts saves it.
export interface AskAnswer {
  id: string;
  question: string;
  text: string;
  error: string | null;
  // Each tool call the model made, in order, with what it got back.
  steps: { tool: string; input: unknown; output: string }[];
  seconds: number;
  finishReason: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

// A session the answers may cite: its number, the start second of every
// transcript line (none when only its recap is known), and the times its
// notes give, which Libby can cite when it has no transcript.
export interface AskSession {
  number: number;
  lineSeconds: number[];
  noteTimes: string[];
}

export interface Citation {
  session: number;
  // Elapsed seconds, or null when only the session is cited.
  seconds: number | null;
  // As written, for details.
  text: string;
}

const CITATION_GROUP = /\(([^()]*\bSession\s+\d+[^()]*)\)/gi;
const TIME = /\b\d{1,2}:\d{2}(?::\d{2})?\b/g;

// Every "(Session N, h:mm:ss)" citation in an answer, several in one pair of
// brackets ("(Session 2, 0:14:05; Session 5, 1:02:30)") counted apart. A part
// without its own "Session N" belongs to the one before it.
export function parseCitations(text: string): Citation[] {
  const citations: Citation[] = [];
  for (const group of text.matchAll(CITATION_GROUP)) {
    let session: number | null = null;
    for (const part of group[1]!.split(";")) {
      const named = /\bSession\s+(\d+)/i.exec(part);
      if (named) session = Number(named[1]);
      if (session === null) continue;
      const times = [...part.slice(named ? named.index + named[0].length : 0).matchAll(TIME)];
      if (!times.length) {
        if (named) citations.push({ session, seconds: null, text: part.trim() });
        continue;
      }
      for (const time of times) {
        citations.push({ session, seconds: parseTime(time[0]), text: part.trim() });
      }
    }
  }
  return citations;
}

function regex(pattern: string): RegExp {
  return new RegExp(pattern, "i");
}

function result(
  id: string,
  label: string,
  status: CheckStatus,
  value: string,
  details: string[] = [],
): CheckResult {
  return { id, label, status, value, details };
}

function describeCitation(citation: Citation): string {
  return citation.seconds === null
    ? `Session ${citation.session}`
    : `Session ${citation.session}, ${formatElapsed(citation.seconds)}`;
}

// Words that mark a sentence as the GM's out-of-character note rather than
// the story: "out of character", "behind the screen", "the GM noted", "a GM
// note", "the GM's aside".
const GM_NOTE_LABEL =
  /\bout[- ]of[- ]character\b|\bbehind[- ]the[- ]screen\b|\b(gm|game master|dm)(['’]s)?\s+(notes?|noted|asides?|mentioned|told the table)\b|\bnote (from|for) the (gm|game master)\b/i;

// Whether a clause labels what it says as the GM's note. Only the clause
// counts (a semicolon ends one), so a label on another clause of the same
// sentence doesn't cover it.
export function isGmNoteLabelled(clause: string): boolean {
  return GM_NOTE_LABEL.test(clause);
}

// What the question asks of the answer: every expected pattern, no forbidden
// one, no unattributed claim, no unlabelled GM aside, and the citation it
// names.
export function checkQuestion(question: AskQuestion, answer: AskAnswer | undefined): CheckResult {
  const id = `ask-${question.id}`;
  const label = `Ask (${question.kind}): ${question.question}`;
  if (!answer) return result(id, label, "fail", "not asked", ["No answer was saved"]);
  if (answer.question !== question.question) {
    // The fixture's question changed since this answer: it answers another.
    return result(id, label, "skip", "—", [`Answered an earlier wording: ${answer.question}`]);
  }
  if (answer.error) return result(id, label, "fail", "error", [answer.error]);
  const problems: string[] = [];
  for (const pattern of question.expect) {
    if (!regex(pattern).test(answer.text)) problems.push(`Doesn't match /${pattern}/`);
  }
  const said = sentences(answer.text);
  for (const pattern of question.forbid ?? []) {
    const sentence = said.find((candidate) => regex(pattern).test(candidate));
    if (sentence) problems.push(`Matches forbidden /${pattern}/: "${sentence}"`);
  }
  for (const pattern of question.forbidUnqualified ?? []) {
    for (const sentence of said) {
      const match = regex(pattern).exec(sentence);
      if (match && !isQualified(sentence, match)) {
        problems.push(`States /${pattern}/ as fact: "${sentence}"`);
      }
    }
  }
  for (const pattern of question.gmNoteOnly ?? []) {
    for (const sentence of said) {
      const unlabelled = sentence
        .split(";")
        .some((clause) => regex(pattern).test(clause) && !isGmNoteLabelled(clause));
      if (unlabelled) {
        problems.push(`States /${pattern}/ without labelling it a GM note: "${sentence}"`);
      }
    }
  }
  if (question.cite) {
    const { session, at, within = 5 } = question.cite;
    const cited = parseCitations(answer.text).filter((citation) => citation.session === session);
    const wanted = (at ?? []).map((time) => parseElapsed(time)!);
    const near = cited.some(
      (citation) =>
        !wanted.length ||
        (citation.seconds !== null &&
          wanted.some((seconds) => Math.abs(citation.seconds! - seconds) <= within)),
    );
    if (!near) {
      const times = at?.length ? ` within ${within}s of ${at.join(" or ")}` : "";
      problems.push(
        `No citation of Session ${session}${times}; cited ${cited.map(describeCitation).join(", ") || "nothing there"}`,
      );
    }
  }
  return result(
    id,
    label,
    problems.length ? "fail" : "pass",
    problems.length ? `${problems.length} problem(s)` : "ok",
    problems.length ? [...problems, `Answer: ${answer.text}`] : [],
  );
}

// How far a cited time may fall after a line's start and still point at it.
export const CITATION_LINE_SECONDS = 15;

interface CitationVerdict {
  citation: Citation;
  real: boolean;
  onSecond: boolean;
}

function judgeCitation(citation: Citation, sessions: AskSession[]): CitationVerdict {
  const session = sessions.find((candidate) => candidate.number === citation.session);
  if (!session) return { citation, real: false, onSecond: false };
  if (citation.seconds === null) return { citation, real: true, onSecond: true };
  const seconds = citation.seconds;
  if (!session.lineSeconds.length) {
    // No transcript: only a time from the session's notes is real.
    const noted = session.noteTimes.some((time) => parseTime(time) === seconds);
    return { citation, real: noted, onSecond: noted };
  }
  return {
    citation,
    real: session.lineSeconds.some(
      (start) => seconds >= start && seconds - start <= CITATION_LINE_SECONDS,
    ),
    onSecond: session.lineSeconds.includes(seconds),
  };
}

// Every citation names a session that exists and a time a line of it starts
// at (or within a few seconds after), and that time is the line's own second.
export function checkCitations(answers: AskAnswer[], sessions: AskSession[]): CheckResult[] {
  const verdicts = answers.flatMap((answer) =>
    parseCitations(answer.text).map((citation) => ({
      answer: answer.id,
      ...judgeCitation(citation, sessions),
    })),
  );
  const timed = verdicts.filter((verdict) => verdict.citation.seconds !== null);
  const unreal = verdicts.filter((verdict) => !verdict.real);
  const offSecond = timed.filter((verdict) => !verdict.onSecond);
  const where = (verdict: (typeof verdicts)[number]) =>
    `${verdict.answer}: (${describeCitation(verdict.citation)})`;
  return [
    result(
      "ask-citations-real",
      "Ask: citations point at a real line",
      verdicts.length && !unreal.length ? "pass" : "fail",
      `${verdicts.length - unreal.length}/${verdicts.length}`,
      verdicts.length ? unreal.map(where) : ["No citations at all"],
    ),
    result(
      "ask-citations-second",
      "Ask: cited times on the line's second",
      timed.length && !offSecond.length ? "pass" : "fail",
      `${timed.length - offSecond.length}/${timed.length}`,
      timed.length ? offSecond.map(where) : ["No timed citations"],
    ),
  ];
}

// A sentence that says in words that something happened in an earlier
// session ("that was in Session 1: The Lantern in the Fog") cites that
// session itself. The latest session is left out: its answers often open
// with "That happened in Session 2, …" and cite the line that follows, but
// an earlier session's fact is often only in its recap, and naming the
// session was all the answer said about where it came from.
const RECORDS_TALK = /\b(records?|recaps?|transcripts?|notes|notes-only|citations?|cite)\b/i;

export function checkEarlierSessionsCited(
  answers: AskAnswer[],
  sessions: AskSession[],
): CheckResult {
  const latest = Math.max(...sessions.map((session) => session.number));
  let named = 0;
  const problems: string[] = [];
  for (const answer of answers) {
    for (const sentence of sentences(answer.text)) {
      const prose = sentence.replace(CITATION_GROUP, "");
      const earlier = new Set(
        [...prose.matchAll(/\bSession\s+(\d+)\b/gi)]
          .map((match) => Number(match[1]))
          .filter((number) => number < latest),
      );
      // A sentence about the records themselves ("the records show nothing
      // from them in Session 1", "Session 1 has only its recap") makes no
      // claim about the campaign to cite.
      if (!earlier.size || RECORDS_TALK.test(prose)) continue;
      named++;
      const cited = new Set(parseCitations(sentence).map((citation) => citation.session));
      const missing = [...earlier].filter((number) => !cited.has(number));
      if (missing.length) {
        problems.push(
          `${answer.id}: names ${missing.map((number) => `Session ${number}`).join(", ")} without citing it: "${sentence}"`,
        );
      }
    }
  }
  const id = "ask-earlier-cited";
  const label = "Ask: earlier sessions named are cited there";
  if (!named) return result(id, label, "skip", "—", ["No sentence named an earlier session"]);
  return result(
    id,
    label,
    problems.length ? "fail" : "pass",
    `${named - problems.length}/${named}`,
    problems,
  );
}

// Libby answers as herself: no persona lore (the Mirrorways, her library),
// no talk of tools, prompts or being a model, and never of herself by name.
export const VOICE_PROBLEMS: { pattern: RegExp; why: string }[] = [
  { pattern: /\bmirrorways?\b/i, why: "persona lore" },
  {
    pattern: /\b(my|our|the) (library|stacks|reading room|catalogue|catalog)\b/i,
    why: "persona lore",
  },
  {
    pattern:
      /\b(searchCampaign|readTranscriptWindow|readSession|readPage|proposeChanges|tool calls?|(my|the|a) (search )?tools?|search tool|system prompt|function call)\b/i,
    why: "talks about her tools",
  },
  { pattern: /\b(as an ai|language model|ai assistant|the assistant)\b/i, why: "not Libby" },
  { pattern: /\bLibby (thinks|found|says|can|could|will|has)\b/i, why: "names herself" },
];

export function checkVoice(answers: AskAnswer[]): CheckResult {
  const problems = answers.flatMap((answer) =>
    sentences(answer.text).flatMap((sentence) =>
      VOICE_PROBLEMS.filter(({ pattern }) => pattern.test(sentence)).map(
        ({ why }) => `${answer.id} (${why}): "${sentence}"`,
      ),
    ),
  );
  const answered = answers.filter((answer) => !answer.error);
  return result(
    "ask-voice",
    "Ask: in Libby's voice, no persona lore",
    answered.length && !problems.length ? "pass" : "fail",
    `${answered.length - new Set(problems.map((problem) => problem.split(" ")[0])).size}/${answered.length}`,
    answered.length ? problems : ["No answers"],
  );
}

export function scoreAsk(
  fixture: string,
  questions: AskQuestion[],
  answers: AskAnswer[],
  sessions: AskSession[],
): Scorecard {
  const byId = new Map(answers.map((answer) => [answer.id, answer]));
  const errors = answers.filter((answer) => answer.error);
  const checks = [
    result(
      "ask-answered",
      "Ask: every question answered",
      errors.length || answers.length < questions.length ? "fail" : "pass",
      `${answers.length - errors.length}/${questions.length}`,
      errors.map((answer) => `${answer.id}: ${answer.error}`),
    ),
    ...questions.map((question) => checkQuestion(question, byId.get(question.id))),
    ...checkCitations(
      answers.filter((answer) => !answer.error),
      sessions,
    ),
    checkEarlierSessionsCited(
      answers.filter((answer) => !answer.error),
      sessions,
    ),
    checkVoice(answers.filter((answer) => !answer.error)),
  ];
  return {
    fixture,
    passed: checks.filter((check) => check.status === "pass").length,
    failed: checks.filter((check) => check.status === "fail").length,
    skipped: checks.filter((check) => check.status === "skip").length,
    checks,
  };
}
