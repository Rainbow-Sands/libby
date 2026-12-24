import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SPEAKER_COLOURS, speakerColour, speakerHue, speakerSlots } from "./speakers.ts";

// Discord ids, as the hash sees them in production.
const ids = (count: number, seed = 1) =>
  Array.from({ length: count }, (_, index) => String(10n ** 17n + BigInt(seed * 7919 + index * 8)));

const distinct = (slots: Map<string, number>) => new Set(slots.values()).size;

describe("speakerSlots", () => {
  it("gives no two speakers of a session one colour, up to the size of the set", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const people = ids(SPEAKER_COLOURS, seed);
      for (let count = 1; count <= SPEAKER_COLOURS; count++) {
        const speakers = people.slice(0, count);
        // All guests, all members, and some of each.
        for (const members of [0, count, Math.floor(count / 2)]) {
          expect(distinct(speakerSlots(people.slice(0, members), speakers))).toBe(count);
        }
      }
    }
  });

  it("does so in a campaign with more members than colours", () => {
    const roster = ids(20);
    for (let from = 0; from <= roster.length - SPEAKER_COLOURS; from++) {
      const speakers = roster.slice(from, from + SPEAKER_COLOURS);
      expect(distinct(speakerSlots(roster, speakers))).toBe(SPEAKER_COLOURS);
    }
  });

  it("separates two people whose old hues were the same", () => {
    const people = ids(400);
    const pair = people.filter((id) => speakerHue(id) === speakerHue(people[0])).slice(0, 2);
    expect(pair).toHaveLength(2);
    expect(distinct(speakerSlots([], pair))).toBe(2);
    expect(distinct(speakerSlots(pair, pair))).toBe(2);
  });

  it("doesn't depend on the order speakers are listed in", () => {
    const roster = ids(6);
    const speakers = [...roster.slice(1), ...ids(4, 50)];
    const slots = speakerSlots(roster, speakers);
    for (const order of [speakers.toReversed(), speakers.toSorted(), [...speakers, ...speakers]]) {
      const again = speakerSlots(roster, order);
      for (const id of speakers) expect(again.get(id)).toBe(slots.get(id));
    }
  });

  it("keeps a member's colour whoever else is there, and when someone joins", () => {
    const roster = ids(SPEAKER_COLOURS);
    const everyone = speakerSlots(roster, roster);
    for (const member of roster) {
      expect(speakerSlots(roster, [member]).get(member)).toBe(everyone.get(member));
    }
    const before = speakerSlots(roster.slice(0, 5), roster.slice(0, 5));
    for (const member of roster.slice(0, 5)) expect(everyone.get(member)).toBe(before.get(member));
  });

  it("gives a guest a colour no member has, so a member who speaks later keeps theirs", () => {
    const roster = ids(5);
    const guest = ids(1, 99)[0];
    const members = speakerSlots(roster, roster);
    const alone = speakerSlots(roster, [guest]).get(guest);
    expect([...members.values()]).not.toContain(alone);
    expect(speakerSlots(roster, [guest, ...roster]).get(guest)).toBe(alone);
  });

  it("keeps the recap's colours in the transcript when it has more speakers", () => {
    const roster = ids(12);
    const recap = roster.slice(4, 9);
    const inRecap = speakerSlots(roster, recap);
    const inTranscript = speakerSlots(roster, recap, roster.slice(2, 10));
    for (const id of recap) expect(inTranscript.get(id)).toBe(inRecap.get(id));
    expect(distinct(inTranscript)).toBe(SPEAKER_COLOURS);
  });

  it("uses every colour once before any twice, and twice before any three times", () => {
    for (const roster of [[], ids(4), ids(30)]) {
      for (let count = SPEAKER_COLOURS + 1; count <= SPEAKER_COLOURS * 3; count++) {
        const uses = Array.from({ length: SPEAKER_COLOURS }, () => 0);
        for (const slot of speakerSlots(roster, ids(count)).values()) uses[slot]++;
        expect(Math.max(...uses) - Math.min(...uses)).toBeLessThanOrEqual(1);
      }
    }
  });
});

// ── The colours themselves ──────────────────────────────────────────────────

type Rgb = [number, number, number];

const css = readFileSync(new URL("../app.css", import.meta.url), "utf8");
function tokens(selector: string): (name: string) => Rgb {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThan(-1);
  const block = css.slice(start, css.indexOf("}", start));
  return (name) => {
    const hex = new RegExp(`--${name}: #([0-9a-f]{6});`).exec(block)?.[1];
    if (!hex) throw new Error(`${selector} has no --${name}`);
    return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255) as Rgb;
  };
}
const themes = {
  light: tokens(":root"),
  "system dark": tokens(":root:not([data-theme])"),
  dark: tokens(':root[data-theme="dark"]'),
};

const linear = (colour: Rgb) =>
  colour.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as Rgb;
const mix = (a: Rgb, b: Rgb, share: number) =>
  a.map((c, index) => c * share + b[index] * (1 - share)) as Rgb;

function contrast(a: Rgb, b: Rgb): number {
  const [low, high] = [a, b]
    .map((colour) => {
      const [red, green, blue] = linear(colour);
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    })
    .toSorted((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

function oklab([r, g, b]: Rgb): Rgb {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

// How each kind of sight sees a linear colour: full colour blindness as
// modelled by Machado, Oliveira & Fernandes (2009). The least difference is in
// OKLab x 100, where 2 is about the smallest anyone sees.
const SIGHTS: { sight: string; least: number; matrix: Rgb[] }[] = [
  {
    sight: "full colour vision",
    least: 15,
    matrix: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  },
  {
    sight: "protanopia",
    least: 8,
    matrix: [
      [0.152286, 1.052583, -0.204868],
      [0.114503, 0.786281, 0.099216],
      [-0.003882, -0.048116, 1.051998],
    ],
  },
  {
    sight: "deuteranopia",
    least: 8,
    matrix: [
      [0.367322, 0.860646, -0.227968],
      [0.280085, 0.672501, 0.047413],
      [-0.01182, 0.04294, 0.968881],
    ],
  },
  {
    sight: "tritanopia",
    least: 7,
    matrix: [
      [1.255528, -0.076749, -0.178779],
      [-0.078411, 0.930809, 0.147602],
      [0.004733, 0.691367, 0.3039],
    ],
  },
];

describe.each(Object.entries(themes))("the %s theme's speaker colours", (_theme, token) => {
  const colours = Array.from({ length: SPEAKER_COLOURS }, (_unused, slot) => {
    const name = /^var\(--(speaker-\d+)\)$/.exec(speakerColour(slot))![1];
    return { name, colour: token(name) };
  });
  const surface = token("surface");
  const sunken = token("surface-sunken");

  it.each(SIGHTS)("are all clearly different with $sight", ({ least, matrix }) => {
    const seen = colours.map(({ name, colour }) => {
      const from = linear(colour);
      const to = matrix.map((row) =>
        Math.min(1, Math.max(0, row[0] * from[0] + row[1] * from[1] + row[2] * from[2])),
      ) as Rgb;
      return { name, lab: oklab(to) };
    });
    for (const [index, a] of seen.entries()) {
      for (const b of seen.slice(index + 1)) {
        const difference = 100 * Math.hypot(...a.lab.map((value, axis) => value - b.lab[axis]));
        expect(difference, `${a.name} and ${b.name}`).toBeGreaterThanOrEqual(least);
      }
    }
  });

  it("are at least 3:1 as marks", () => {
    for (const { name, colour } of colours) {
      for (const under of [surface, sunken]) {
        expect(contrast(colour, under), name).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("are at least 4.5:1 as names in the transcript, also on a cited turn", () => {
    const source = readFileSync(
      new URL("./components/SessionTranscript.svelte", import.meta.url),
      "utf8",
    );
    const shares = [...source.matchAll(/var\(--speaker\) (\d+)%, var\(--ink\)/g)];
    expect(shares).toHaveLength(2);
    const cited = mix(token("gold"), surface, 0.14);
    for (const [, share] of shares) {
      for (const { name, colour } of colours) {
        const text = mix(colour, token("ink"), Number(share) / 100);
        for (const under of [surface, sunken, cited]) {
          expect(contrast(text, under), name).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});
