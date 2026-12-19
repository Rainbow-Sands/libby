import { describe, expect, test } from "vitest";
import { isSafeUrl, renderMarkdown } from "./markdown.ts";
import { linkMarkdown, type Block, type Inline } from "./linked-markdown.ts";

// No tag or attribute from the input may survive as markup.
function expectInert(output: string) {
  expect(output).not.toMatch(/<script/i);
  expect(output).not.toMatch(/<(img|svg|iframe|div|a|details)\b[^>]*\son\w+=/i);
  expect(output).not.toMatch(/<iframe/i);
  expect(output).not.toMatch(/(href|src)="\s*(javascript|data|vbscript):/i);
}

const ATTACKS = [
  "<script>alert(1)</script>",
  "Before <script>alert(1)</script> after",
  '<img src="x" onerror="alert(1)">',
  "Text <img src=x onerror=alert(1)> inline",
  "<svg onload=alert(1)></svg>",
  '<a href="javascript:alert(1)">click</a>',
  '<iframe src="javascript:alert(1)"></iframe>',
  "<details open ontoggle=alert(1)>",
  "[click](javascript:alert(1))",
  "[click](JaVaScRiPt:alert(1))",
  "[click](  javascript:alert(1))",
  "[click](<java\tscript:alert(1)>)",
  "[click](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
  "[click](vbscript:msgbox(1))",
  "[click][ref]\n\n[ref]: javascript:alert(1)",
  "<javascript:alert(1)>",
  "![pic](javascript:alert(1))",
  '![pic"><script>alert(1)</script>](https://example.com/a.png)',
  "- item <script>alert(1)</script>\n- [x](javascript:alert(1))",
  "> quote <img src=x onerror=alert(1)>",
];

describe("renderMarkdown", () => {
  test.each(ATTACKS)("neutralises %s", (markdown) => {
    expectInert(renderMarkdown(markdown));
  });

  test("shows raw HTML as text", () => {
    expect(renderMarkdown("<script>alert(1)</script>")).toContain(
      "&lt;script&gt;alert(1)&lt;/script&gt;",
    );
    expect(renderMarkdown("a <b onclick=x>bold</b> word")).toBe(
      "<p>a &lt;b onclick=x&gt;bold&lt;/b&gt; word</p>\n",
    );
  });

  test("keeps the text of a dropped link", () => {
    expect(renderMarkdown("[click me](javascript:alert(1))")).toBe("<p>click me</p>\n");
    expect(renderMarkdown("![a pic](javascript:alert(1))")).toBe("<p>a pic</p>\n");
  });

  test("keeps ordinary markdown", () => {
    const rendered = renderMarkdown(
      "## Recap\n\nThe party met **Magister Ven** and _lied_.\n\n- one\n- two\n\n> said `this`",
    );
    expect(rendered).toContain("<h2>Recap</h2>");
    expect(rendered).toContain("<strong>Magister Ven</strong>");
    expect(rendered).toContain("<em>lied</em>");
    expect(rendered).toContain("<li>one</li>");
    expect(rendered).toContain("<blockquote>");
    expect(rendered).toContain("<code>this</code>");
  });

  test("keeps web, mail and in-app links", () => {
    expect(renderMarkdown("[site](https://example.com/a?b=1)")).toContain(
      '<a href="https://example.com/a?b=1">site</a>',
    );
    expect(renderMarkdown("[mail](mailto:dm@example.com)")).toContain(
      '<a href="mailto:dm@example.com">mail</a>',
    );
    expect(renderMarkdown("[page](/campaigns/1/world/hollowmere)")).toContain(
      '<a href="/campaigns/1/world/hollowmere">page</a>',
    );
    expect(renderMarkdown("[moment](?tab=transcript#at-125)")).toContain(
      '<a href="?tab=transcript#at-125">moment</a>',
    );
    expect(renderMarkdown("![map](https://example.com/map.png)")).toContain(
      '<img src="https://example.com/map.png" alt="map">',
    );
  });
});

describe("isSafeUrl", () => {
  test.each([
    "https://example.com",
    "http://example.com",
    "mailto:a@example.com",
    "/campaigns/1",
    "#at-12",
    "?tab=record",
    "relative/page",
    "/path/with:colon",
  ])("allows %s", (url) => expect(isSafeUrl(url)).toBe(true));

  test.each([
    "javascript:alert(1)",
    " javascript:alert(1)",
    "\u0001javascript:alert(1)",
    "java\nscript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,x",
    "vbscript:x",
    "file:///etc/passwd",
  ])("refuses %j", (url) => expect(isSafeUrl(url)).toBe(false));
});

function inlineLinks(children: Inline[]): string[] {
  return children.flatMap((child) =>
    child.type === "link"
      ? [child.href, ...inlineLinks(child.children)]
      : "children" in child
        ? inlineLinks(child.children)
        : [],
  );
}

function blockHtml(blocks: Block[]): string {
  return blocks.map((block) => (block.type === "html" ? block.html : "")).join("");
}

describe("linkMarkdown", () => {
  test.each(ATTACKS)("neutralises %s", (markdown) => {
    const blocks = linkMarkdown(markdown, null);
    expectInert(blockHtml(blocks));
    for (const block of blocks) {
      if (block.type === "paragraph") {
        for (const href of inlineLinks(block.children)) expect(isSafeUrl(href)).toBe(true);
      }
    }
  });

  test("keeps page links in paragraphs and safe links in other blocks", () => {
    const blocks = linkMarkdown(
      "Met **Ven** at [the inn](/campaigns/1/world/inn).\n\n- [Saltreach](/campaigns/1/world/saltreach)",
      (text) => (text.includes("Ven") ? [{ text: "Ven", slug: "ven" }] : [{ text }]),
    );
    expect(blocks[0]).toEqual({
      type: "paragraph",
      children: [
        { type: "text", segments: [{ text: "Met " }] },
        { type: "strong", children: [{ type: "text", segments: [{ text: "Ven", slug: "ven" }] }] },
        { type: "text", segments: [{ text: " at " }] },
        {
          type: "link",
          href: "/campaigns/1/world/inn",
          children: [{ type: "text", segments: [{ text: "the inn" }] }],
        },
        { type: "text", segments: [{ text: "." }] },
      ],
    });
    expect(blockHtml(blocks)).toContain('<a href="/campaigns/1/world/saltreach">Saltreach</a>');
  });
});
