import { describe, expect, test, it } from "vitest";
import {
  describeGaps,
  goneTracksNote,
  ifNoneWorks,
  keptTextNotes,
  missingAudioNote,
  unsplitTracksConfirm,
} from "./transcript-gaps.ts";

const gone = (...names: (string | null)[]) =>
  names.map((username, i) => ({ username, player: username ?? `${i}`, hasMore: false }));
// One of whose recordings is gone, of several.
const partly = (...names: (string | null)[]) =>
  names.map((username, i) => ({ username, player: username ?? `${i}`, hasMore: true }));

// Two recordings of one player without a name.
const twice = (hasMore: boolean) =>
  Array.from({ length: 2 }, () => ({ username: null, player: "track-01", hasMore }));

const both = { hasTranscript: true, hasRecap: true };

describe("partial transcript notice", () => {
  test("describes the gap length when it is known, partly known or unknown", () => {
    expect(describeGaps({ clips: 1, seconds: 20, unknownLength: 0, unread: 0 })).toBe(
      "1 clip (under a minute)",
    );
    expect(describeGaps({ clips: 2, seconds: 60, unknownLength: 1, unread: 0 })).toBe(
      "2 clips (at least 1 minute)",
    );
    expect(describeGaps({ clips: 2, seconds: 0, unknownLength: 2, unread: 0 })).toBe("2 clips");
  });

  test("names the players whose whole recording is gone, and what misses them", () => {
    const morgan =
      "Libby no longer has Morgan's recording, so what Morgan said is missing from the transcript and recap.";
    expect(goneTracksNote(gone("Morgan"), both)).toBe(morgan);
    expect(goneTracksNote(gone("Morgan", "Morgan"), both)).toBe(morgan);
    expect(goneTracksNote(gone(null), both)).toBe(
      "Libby no longer has one player's recording, so what they said is missing from the transcript and recap.",
    );
    expect(goneTracksNote(gone("Morgan", "Pip"), both)).toBe(
      "Libby no longer has the recordings of Morgan and Pip, so what they said is missing from the transcript and recap.",
    );
    expect(goneTracksNote(gone("Morgan", "Pip", "Quill"), both)).toContain(
      "Morgan, Pip and Quill, so",
    );
    expect(goneTracksNote(gone(), both)).toBeNull();

    const transcript = { hasTranscript: true, hasRecap: false };
    expect(goneTracksNote(gone("Morgan"), transcript)).toBe(
      "Libby no longer has Morgan's recording, so what Morgan said is missing from the transcript.",
    );
    const neither = { hasTranscript: false, hasRecap: false };
    expect(goneTracksNote(gone("Morgan"), neither)).toBe("Libby no longer has Morgan's recording.");
    expect(goneTracksNote(gone("Morgan", "Pip", null), neither)).toBe(
      "Libby no longer has the recordings of Morgan and Pip. Libby no longer has one player's recording.",
    );
  });

  test("says less when another recording of the player is there", () => {
    const transcript = { hasTranscript: true, hasRecap: false };
    const neither = { hasTranscript: false, hasRecap: false };
    const morgan =
      "Libby no longer has one of Morgan's recordings, so the transcript and recap may miss some of what Morgan said.";
    expect(goneTracksNote(partly("Morgan"), both)).toBe(morgan);
    expect(goneTracksNote(partly("Morgan"), transcript)).toBe(
      "Libby no longer has one of Morgan's recordings, so the transcript may miss some of what Morgan said.",
    );
    expect(goneTracksNote(partly("Morgan"), neither)).toBe(
      "Libby no longer has one of Morgan's recordings.",
    );
    expect(goneTracksNote(partly("Morgan", "Morgan"), both)).toBe(
      "Libby no longer has some of Morgan's recordings, so the transcript and recap may miss some of what Morgan said.",
    );
    expect(goneTracksNote(partly(null), both)).toBe(
      "Libby no longer has one of a player's recordings, so the transcript and recap may miss some of what they said.",
    );
    expect(goneTracksNote(partly(null, null), both)).toBe(
      "Libby no longer has some of the players' recordings, so the transcript and recap may miss some of what they said.",
    );
    expect(goneTracksNote([...gone("Pip"), ...partly("Morgan", "Quill")], neither)).toBe(
      "Libby no longer has Pip's recording. Libby no longer has one of Morgan's recordings. Libby no longer has one of Quill's recordings.",
    );
  });

  test("tells how many players without a name miss a recording, not how many recordings", () => {
    const several =
      "Libby no longer has some of the players' recordings, so the transcript and recap may miss some of what they said.";
    expect(goneTracksNote(gone(null, null), both)).toBe(several);
    expect(goneTracksNote([gone(null)[0]!, partly(null, null)[1]!], both)).toBe(several);
    expect(goneTracksNote(twice(false), both)).toBe(goneTracksNote(gone(null), both));
    expect(goneTracksNote(twice(true), both)).toBe(goneTracksNote(partly(null), both));
  });

  test("says what is missing when the conversion broke on uploaded recordings", () => {
    const none = { clips: 0, seconds: 0, unknownLength: 0, unread: 0, goneTracks: [] };
    expect(missingAudioNote({ ...none, breakingTracks: 1 }, null, both)).toBe(
      "Libby couldn't prepare 1 of the uploaded recordings for transcribing, so what was said in it is missing from the transcript and recap.",
    );
    expect(
      missingAudioNote({ ...none, breakingTracks: 2 }, null, {
        hasTranscript: true,
        hasRecap: false,
      }),
    ).toBe(
      "Libby couldn't prepare 2 of the uploaded recordings for transcribing, so what was said in them is missing from the transcript.",
    );
  });

  test("tells a gone recording apart from clips that couldn't be transcribed", () => {
    const none = { clips: 0, seconds: 0, unknownLength: 0, unread: 0 };
    const neither = { hasTranscript: false, hasRecap: false };
    expect(missingAudioNote({ ...none, goneTracks: [], breakingTracks: 0 }, null, both)).toBeNull();
    for (const kept of [both, neither]) {
      expect(
        missingAudioNote({ ...none, goneTracks: gone("Pip"), breakingTracks: 0 }, null, kept),
      ).toBe(goneTracksNote(gone("Pip"), kept));
    }
    expect(
      missingAudioNote(
        { ...none, clips: 2, unknownLength: 2, goneTracks: gone("Pip"), breakingTracks: 0 },
        null,
        both,
      ),
    ).toBe(
      `Libby couldn't transcribe 2 clips, so the transcript and recap may miss what was said then. ${goneTracksNote(gone("Pip"), both)}`,
    );
  });
});

it("tells admins how many clips kept their earlier text", () => {
  expect(keptTextNotes({ failed: 1, silent: 0 })[0]).toBe(
    "Libby couldn't transcribe 1 clip again, so it keeps the text from an earlier transcription. The saved audio may be gone; the worker log has its error.",
  );
  expect(keptTextNotes({ failed: 3, silent: 0 })[0]).toBe(
    "Libby couldn't transcribe 3 clips again, so they keep the text from an earlier transcription. The saved audio may be gone; the worker log has their errors.",
  );
});

const silentNote = (kept: string) =>
  `The transcription service answered, but Libby heard no speech in any clip she sent again, so ${kept} the text from an earlier transcription. Check that the transcription provider and model work (Test connection), then regenerate the transcript.`;

it("says when the service answered but heard nothing", () => {
  expect(keptTextNotes({ failed: 0, silent: 1 })).toEqual([silentNote("1 clip keeps")]);
  expect(keptTextNotes({ failed: 1, silent: 5 })).toEqual([
    expect.stringContaining("couldn't transcribe 1 clip again"),
    silentNote("5 clips keep"),
  ]);
  expect(keptTextNotes({ failed: 0, silent: 0 })).toEqual([]);
});

const unread = (count: number, clips = 0) => ({
  clips,
  seconds: clips * 20,
  unknownLength: 0,
  unread: count,
  goneTracks: [],
  breakingTracks: 0,
});

describe("the note on what is missing", () => {
  const gaps = {
    clips: 3,
    seconds: 250,
    unknownLength: 0,
    unread: 0,
    goneTracks: [],
    breakingTracks: 0,
  };

  const LINES = { hasTranscript: true, hasRecap: true };
  const NOTHING = { hasTranscript: false, hasRecap: false };
  const RECAP_ONLY = { hasTranscript: false, hasRecap: true };
  const one = { ...gaps, clips: 1, seconds: 50 };
  const MISS = ", so the transcript and recap may miss what was said then.";
  const NONE = ". There is no transcript or recap.";

  test("is only there when something is missing", () => {
    for (const kept of [LINES, NOTHING, RECAP_ONLY]) {
      expect(missingAudioNote(null, null, kept)).toBeNull();
    }
  });

  test("tells clips she hasn't transcribed from ones that wait for a new transcript", () => {
    const late = (transcribed: number, seconds: number, unknownLength = 0) => ({
      ...gaps,
      clips: 3 + transcribed,
      seconds: 250 + seconds,
      unknownLength,
      late: 3,
      transcribed,
      transcribedLength: { seconds, unknownLength },
    });
    const first = `Libby hasn't transcribed 3 clips (about 4 minutes)${MISS}`;
    expect(missingAudioNote(late(3, 240), null, LINES)).toBe(
      `${first} Another 3 clips (about 4 minutes) aren't in the transcript yet either.`,
    );
    expect(missingAudioNote(late(1, 50), null, LINES)).toBe(
      `${first} Another clip (about 1 minute) isn't in the transcript yet either.`,
    );
    expect(missingAudioNote(late(1, 0, 1), null, LINES)).toBe(
      `${first} Another clip isn't in the transcript yet either.`,
    );
  });

  test("names unreadable recordings beside ones the conversion broke on", () => {
    expect(missingAudioNote({ ...unread(1), breakingTracks: 1 }, null, LINES)).toBe(
      "Libby couldn't read 1 of the uploaded recordings, so what was said in it is missing from the transcript and recap. Libby couldn't prepare 1 of the uploaded recordings for transcribing, so what was said in it is missing from the transcript and recap.",
    );
    // Libby has the words of some of the clips beside it.
    expect(missingAudioNote({ ...unread(1, 3), transcribed: 1 }, null, LINES)).toMatch(
      / 3 clips \(about 1 minute\) aren't in the transcript yet, so the transcript and recap may miss/,
    );
    expect(missingAudioNote({ ...unread(1, 3), notFound: 3, expired: 3 }, null, LINES)).toMatch(
      / She also no longer has the audio of 3 clips \(about 1 minute\)\.$/,
    );
  });

  test("says what is missing when uploaded recordings couldn't be read", () => {
    const READ = "Libby couldn't read 1 of the uploaded recordings";
    expect(missingAudioNote(unread(1), null, LINES)).toBe(
      `${READ}, so what was said in it is missing from the transcript and recap.`,
    );
    expect(missingAudioNote(unread(2), null, LINES)).toBe(
      "Libby couldn't read 2 of the uploaded recordings, so what was said in them is missing from the transcript and recap.",
    );
    expect(missingAudioNote(unread(1, 3), null, LINES)).toMatch(
      / She also couldn't transcribe 3 clips \(about 1 minute\)\.$/,
    );
    expect(missingAudioNote({ ...unread(1, 3), notFound: 3 }, null, LINES)).toMatch(
      / She also couldn't find the audio of 3 clips \(about 1 minute\)\.$/,
    );
    expect(missingAudioNote(unread(1), null, RECAP_ONLY)).toBe(`${READ}.`);
    expect(missingAudioNote(unread(1), null, NOTHING)).toBe(
      `${READ}. There is no transcript or recap.`,
    );
    expect(
      missingAudioNote(
        { ...unread(1), goneTracks: [{ username: "Pip", player: "pip", hasMore: false }] },
        null,
        LINES,
      ),
    ).toBe(
      `${READ}, so what was said in it is missing from the transcript and recap. ${goneTracksNote(gone("Pip"), LINES)}`,
    );
  });

  test.each([
    [gaps, null, "Libby couldn't transcribe 3 clips (about 4 minutes)"],
    [{ ...gaps, notFound: 2 }, null, "Libby couldn't transcribe 3 clips (about 4 minutes)"],
    [{ ...gaps, notFound: 3 }, null, "Libby couldn't find the audio of 3 clips (about 4 minutes)"],
    [{ ...gaps, late: 1 }, null, "Libby hasn't transcribed 3 clips (about 4 minutes)"],
    [null, 3, "Libby couldn't use 3 clips from this session"],
    [null, 1, "Libby couldn't use 1 clip from this session"],
    [gaps, 1, "Libby couldn't transcribe 3 clips (about 4 minutes) and couldn't use 1 other"],
    [one, 2, "Libby couldn't transcribe 1 clip (about 1 minute) and couldn't use 2 others"],
  ])("counts them, and goes by what the session has: %j, %j", (missing, unused, sentence) => {
    expect(missingAudioNote(missing, unused, LINES)).toBe(sentence + MISS);
    expect(missingAudioNote(missing, unused, NOTHING)).toBe(sentence + NONE);
    expect(missingAudioNote(missing, unused, RECAP_ONLY)).toBe(`${sentence}.`);
    expect(missingAudioNote(missing, unused, { hasTranscript: true, hasRecap: false })).toBe(
      `${sentence}, so the transcript may miss what was said then.`,
    );
  });

  test("doesn't say that Libby couldn't transcribe clips whose words she has by now", () => {
    const some = { ...gaps, transcribed: 1 };
    const missing = "3 clips (about 4 minutes) aren't in the transcript yet";
    expect(missingAudioNote(some, null, LINES)).toBe(missing + MISS);
    expect(missingAudioNote(some, null, NOTHING)).toBe(`${missing}.`);
    expect(missingAudioNote({ ...one, transcribed: 1 }, null, LINES)).toBe(
      `1 clip (about 1 minute) isn't in the transcript yet${MISS}`,
    );
    expect(missingAudioNote(some, 2, LINES)).toBe(
      `${missing}${MISS} Libby couldn't use 2 clips from this session${MISS}`,
    );
  });
});

describe("the question before tracks are cut again", () => {
  const stays = "What she has already transcribed stays.";

  test("says what a run does for recordings she didn't get to, and for ones she no longer has", () => {
    expect(unsplitTracksConfirm(2, { goneTracks: [], breakingTracks: [] }, "nothing", true)).toBe(
      `Libby cuts up the recordings she didn't get to, transcribes what's missing, and writes the recap and title. ${stays}`,
    );
    expect(
      unsplitTracksConfirm(2, { goneTracks: gone("Morgan"), breakingTracks: [] }, "nothing", true),
    ).toBe(
      `Libby cuts up the recordings she didn't get to and looks again for the ones she no longer has, transcribes what's missing, and writes the recap and title. ${stays}`,
    );
    expect(
      unsplitTracksConfirm(1, { goneTracks: gone("Morgan"), breakingTracks: [] }, null, false),
    ).toBe(
      `Libby looks for Morgan's recording again. If it's back, she transcribes it and writes the recap and title. ${stays}`,
    );
  });

  test("doesn't make the recap depend on the recording when it is written either way", () => {
    expect(
      unsplitTracksConfirm(1, { goneTracks: gone("Morgan"), breakingTracks: [] }, "writes", true),
    ).toBe(
      `Libby looks for Morgan's recording again, transcribes what's missing, and writes the recap and title. ${stays}`,
    );
  });

  test("says that she listens again to clips without words", () => {
    const asked = (silent: number) =>
      unsplitTracksConfirm(
        1,
        { goneTracks: gone("Morgan"), breakingTracks: [] },
        null,
        false,
        silent,
      );
    expect(asked(2)).toBe(
      `Libby looks for Morgan's recording again. If it's back, she transcribes it and writes the recap and title. She also listens again to the 2 clips in which she heard no words. ${stays}`,
    );
    expect(asked(1)).toContain(
      " She also listens again to the clip in which she heard no words. What",
    );
  });

  test("speaks of several recordings she no longer has", () => {
    expect(
      unsplitTracksConfirm(
        2,
        { goneTracks: gone("Morgan", "Pip"), breakingTracks: [] },
        "nothing",
        true,
      ),
    ).toBe(
      `Libby looks for the recordings of Morgan and Pip again. If any of them are back, she transcribes them and writes the recap and title again. If none are, nothing changes. ${stays}`,
    );
    expect(
      unsplitTracksConfirm(
        2,
        { goneTracks: [...gone("Pip"), ...partly("Morgan")], breakingTracks: [] },
        null,
        false,
      ),
    ).toContain("looks for Pip's recording and one of Morgan's recordings again.");
  });
});

const broke = (username: string | null, place = 1, of = 1) => ({ username, place, of });
const ask = (
  breakingTracks: ReturnType<typeof broke>[],
  outcome: "writes" | "nothing" | null,
  { goneTracks = [] as ReturnType<typeof gone>, others = 0, hasRecap = outcome !== null } = {},
) => {
  const unsplit = breakingTracks.length + goneTracks.length + others;
  return unsplitTracksConfirm(unsplit, { breakingTracks, goneTracks }, outcome, hasRecap);
};

describe("the question before recordings are converted again", () => {
  const stays = "What she has already transcribed stays.";

  test("says what a run does when it works and when it doesn't", () => {
    expect(ask([broke("Pip")], "nothing")).toBe(
      `Libby tries to convert Pip's recording again. If it works, she transcribes it and writes the recap and title again. If it doesn't, nothing changes. ${stays}`,
    );
    expect(ask([broke("Morgan"), broke("Pip")], "nothing")).toBe(
      `Libby tries to convert the recordings of Morgan and Pip again. If it works for any of them, she transcribes those and writes the recap and title again. If it works for none, nothing changes. ${stays}`,
    );
    expect(ask([broke("Pip")], "writes")).toBe(
      `Libby tries to convert Pip's recording again, transcribes what's missing, and writes the recap and title. ${stays}`,
    );
    expect(ask([broke("Pip")], null)).toBe(
      `Libby tries to convert Pip's recording again. If it works, she transcribes it and writes the recap and title. ${stays}`,
    );
  });

  test("speaks of a second recap only when there is one", () => {
    // Nobody spoke in what she had.
    const finished = ask([broke("Pip")], "nothing", { hasRecap: false });
    expect(finished).toContain("writes the recap and title. If it doesn't, nothing changes.");
    expect(ask([broke("Pip")], null, { hasRecap: true })).toContain("recap and title again.");
  });

  test("counts a player's recordings in words up to ten", () => {
    const pips = (count: number) =>
      ask(
        Array.from({ length: count }, (_, i) => broke("Pip", i + 1, count)),
        "nothing",
      );
    expect(pips(10)).toContain("convert ten of Pip's recordings again.");
    expect(pips(11)).toContain("convert 11 of Pip's recordings again.");
    expect(pips(12)).toContain("convert 12 of Pip's recordings again.");
  });

  test("beside recordings she no longer has", () => {
    const goneTracks = gone("Morgan");
    expect(ask([broke("Pip")], "nothing", { goneTracks })).toBe(
      `Libby tries the recordings of Morgan and Pip again. If any of them work this time, she transcribes those and writes the recap and title again. If none do, nothing changes. ${stays}`,
    );
    expect(ask([broke("Pip")], "writes", { goneTracks })).toBe(
      `Libby tries the recordings of Morgan and Pip again, transcribes what's missing, and writes the recap and title. ${stays}`,
    );
    expect(ask([broke("Pip")], null, { goneTracks })).toBe(
      `Libby tries the recordings of Morgan and Pip again. If any of them work this time, she transcribes those and writes the recap and title. ${stays}`,
    );
    expect(ask([broke("Pip")], "nothing", { goneTracks: partly("Morgan") })).toContain(
      "Libby tries Pip's recording and one of Morgan's recordings again. If any",
    );
    expect(ask([broke("Pip", 2, 2)], "nothing", { goneTracks: partly("Pip") })).toContain(
      "Libby tries two of Pip's recordings again. If any",
    );
    // Both of Morgan's are gone.
    expect(ask([broke("Pip")], "nothing", { goneTracks: gone("Morgan", "Morgan") })).toContain(
      "Libby tries Pip's recording and two of Morgan's recordings again.",
    );
  });

  test.each([[[]], [gone("Morgan")]])("beside recordings she didn't get to (%#)", (goneTracks) => {
    expect(ask([broke("Pip")], "nothing", { goneTracks, others: 1 })).toBe(
      `Libby goes through the recordings that are still missing, transcribes what she can, and writes the recap and title. ${stays}`,
    );
  });

  test.each([
    [[broke("Pip", 2, 3)], "one of Pip's recordings"],
    [[broke("Pip", 1, 3), broke("Pip", 2, 3), broke("Pip", 3, 3)], "three of Pip's recordings"],
    [[broke("Quill", 1, 2), broke("Pip")], "Pip's recording and one of Quill's recordings"],
    [[broke(null)], "one player's recording"],
    [[broke(null, 1, 2)], "one of a player's recordings"],
    [[broke(null), broke(null)], "some of the players' recordings"],
  ])("names whose they are (%#)", (tracks, what) => {
    expect(ask(tracks, null)).toContain(`Libby tries to convert ${what} again. If `);
  });
});

it.each([
  // finished, failed clips, those not found, clips with words, unpublished
  [true, 0, 0, 3, false, "nothing"],
  [true, 0, 0, 3, true, "writes"],
  [true, 2, 1, 0, false, "writes"],
  // One of the clips may be back, though the track isn't. The words she has are
  // in the transcript already.
  [true, 2, 2, 3, false, null],
  [true, 2, 2, 0, false, null],
  [false, 0, 0, 1, false, "writes"],
  [false, 2, 1, 0, false, "writes"],
  [false, 0, 0, 0, false, null],
  [false, 2, 2, 0, false, null],
] as const)(
  "tells what a run does when the tracks are still gone (%s, %i, %i, %i, %s)",
  (finished, retryableClips, notFoundClips, clipsWithWords, unpublished, does) => {
    const clips = { retryableClips, notFoundClips, clipsWithWords };
    expect(ifNoneWorks(finished, clips, unpublished)).toBe(does);
  },
);
