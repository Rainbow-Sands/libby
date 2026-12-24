import { describe, expect, it } from "vitest";
import { describeUnusable, fileProblem } from "./audio-file.ts";

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, "hex"));
// A header, then what sound looks like.
const file = (hex: string) =>
  new Uint8Array([...bytes(hex), ...Array.from({ length: 200 }, (_, i) => (i * 37) % 256)]);

describe("fileProblem", () => {
  // The first bytes of files that ffmpeg 5.1.9, the worker's, was seen to read.
  it.each([
    ["3gp", "0000001c6674797033677034"],
    ["aac", "fff14c401b7ffcde02004c61"],
    ["ac3", "0b77480d0c402f842bc1c77a"],
    ["aiff", "464f524d0004652e41494646"],
    ["amr", "2321414d520a3c48f51f9666"],
    ["asf and wma", "3026b2758e66cf11a6d900aa"],
    ["au", "2e736e640000002000046500"],
    ["avi", "524946467480000041564920"],
    ["caf", "636166660001000064657363"],
    ["dts", "7ffe8001fc3c75b036c00138"],
    ["flac", "664c61430000002212001200"],
    ["flv", "464c56010400000009000000"],
    ["m4a", "0000001c667479704d344120"],
    ["mkv, mka and webm", "1a45dfa3a34286810142f781"],
    ["mov", "000000146674797071742020"],
    ["mp2", "fffde4c4dbbcbcbbbbbfffff"],
    ["mp3 with a tag", "494433040000000000235453"],
    ["mp3 without a tag", "fffb90640000000000000000"],
    ["mp4", "0000001c6674797069736f6d"],
    ["mpg", "000001ba2100010001800813"],
    ["ogg, opus and spx", "4f6767530002000000000000"],
    ["rf64", "52463634ffffffff57415645"],
    ["ts", "474011100042f0250001c100"],
    ["tta", "5454413101000100100080bb"],
    ["voc", "437265617469766520566f69"],
    ["w64", "726966662e91cf11a5d628db"],
    ["wav", "524946464665040057415645"],
    ["wv", "7776706b9459000010040000"],
    ["something unknown", "0102030405060708090a0b0c"],
  ])("takes %s", (_format, head) => {
    expect(fileProblem(file(head))).toBeNull();
  });

  it("takes sound without any byte that text never has, since it is no text either", () => {
    const loud = Uint8Array.from({ length: 4096 }, (_, index) => 0x80 + ((index * 37) % 0x80));
    expect(fileProblem(loud)).toBeNull();
  });

  it("takes a recording that begins with silence", () => {
    expect(fileProblem(new Uint8Array(4096))).toBeNull();
  });

  it.each([
    ["a ZIP, such as Craig's", "504b03041400000000008dba", "archive"],
    ["a RAR", "526172211a0701003392b5e5", "archive"],
    ["a 7z", "377abcaf271c000400000000", "archive"],
    ["a PNG", "89504e470d0a1a0a0000000d", "unreadable"],
    ["a JPEG", "ffd8ffe000104a4649460001", "unreadable"],
    ["a WebP", "524946467480000057454250", "unreadable"],
    ["an iPhone photo", "000000246674797068656963", "unreadable"],
    ["a PDF", "255044462d312e340a", "unreadable"],
    ["an Audacity project", "53514c69746520666f726d6174203300", "unreadable"],
  ])("turns down %s", (_what, head, problem) => {
    expect(fileProblem(file(head))).toBe(problem);
  });

  it.each([
    ["notes", "Session notes: the bell rang twice.\r\n"],
    ["a playlist", "#EXTM3U\n#EXTINF:3,\na.mp3\n"],
    ["text cut in the middle of a letter", "é".repeat(3000)],
  ])("turns down %s, whatever it is called", (_what, text) => {
    expect(fileProblem(new TextEncoder().encode(text).subarray(0, 4095))).toBe("unreadable");
  });

  it("turns down an empty file", () => {
    expect(fileProblem(new Uint8Array())).toBe("empty");
  });
});

describe("describeUnusable", () => {
  it("names each file and says why, before anything is sent", async () => {
    const files = [
      new File([file("664c61430000002212001200")], "1-dana.flac"),
      new File([], "2-omar.flac"),
      new File([file("504b03041400000000008dba")], "craig.zip"),
      new File(["hello"], "info.txt"),
    ];
    expect(await describeUnusable(files)).toEqual([
      "2-omar.flac is empty.",
      "craig.zip is an archive, such as a ZIP. Unpack it and choose the recordings inside.",
      "info.txt isn't a recording Libby can read. Try exporting it as MP3 or WAV.",
    ]);
  });
});
