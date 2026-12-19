import { describe, expect, test } from "vitest";
import { renderMarkdown, safeUrl } from "./markdown.ts";
import { linkMarkdown, type Block, type Inline } from "./linked-markdown.ts";

// What a browser would take as the URL's scheme, worked out independently of
// safeUrl. Emitted URLs may hold no character reference other than the five
// escapes, so the browser decodes nothing that was not checked.
function browserScheme(attribute: string): string | null {
  expect(attribute.replace(/&(amp|lt|gt|quot|#39);/g, "")).not.toContain("&");
  const url = attribute
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0020]/g, "");
  if (url.startsWith("//")) return "protocol-relative";
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  return match ? match[1].toLowerCase() : null;
}

function expectSafeUrl(url: string) {
  expect([null, "http", "https", "mailto"]).toContain(browserScheme(url));
}

// No tag or attribute from the input may survive as markup, and every URL
// left in the output must be web, mail or same-site.
function expectInert(output: string) {
  expect(output).not.toMatch(/<script/i);
  expect(output).not.toMatch(/<(img|svg|iframe|div|a|details)\b[^>]*\son\w+=/i);
  expect(output).not.toMatch(/<iframe/i);
  for (const [, url] of output.matchAll(/\s(?:href|src)="([^"]*)"/g)) expectSafeUrl(url);
}

// Character references that hide the scheme from a naive check.
const ENCODED_SCHEMES = [
  "javascript&colon;alert(1)",
  "javascript&#58;alert(1)",
  "javascript&#058alert(1)",
  "javascript&#x3A;alert(1)",
  "javascript&#X3a;alert(1)",
  "&#106;avascript:alert(1)",
  "&#x6A;avascript:alert(1)",
  "java&#10;script:alert(1)",
  "java&Tab;script:alert(1)",
  "java&NewLine;script:alert(1)",
  "&#0;javascript:alert(1)",
  "javascript&amp;colon;alert(1)",
  "data&colon;text/html,<script>alert(1)</script>",
  "//evil.example/phish",
  "&sol;&sol;evil.example/phish",
];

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
  ...ENCODED_SCHEMES.flatMap((url) => [
    `[x](${url})`,
    `![x](${url})`,
    `[x][r]\n\n[r]: ${url}`,
    `![x][r]\n\n[r]: ${url}`,
    `- [x](${url})\n- ![x](${url})`,
    `> [x](${url})`,
    `| a | b |\n|---|---|\n| [x](${url}) | ![x](${url}) |`,
  ]),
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

  // img-src allows only 'self', https: and blob:, so any other image would
  // show broken. Links keep http: and mailto:.
  test.each([
    ["![old map](http://example.com/map.png)", "<p>old map</p>\n"],
    ["![old map](HTTP://example.com/map.png)", "<p>old map</p>\n"],
    ["![old map](http&colon;//example.com/map.png)", "<p>old map</p>\n"],
    ["![mail](mailto:dm@example.com)", "<p>mail</p>\n"],
    ['![<b>"x"</b>](http://example.com/x.png)', "<p>&lt;b&gt;&quot;x&quot;&lt;/b&gt;</p>\n"],
  ])("shows the alt text of an image the page could not load: %j", (markdown, expected) => {
    expect(renderMarkdown(markdown)).toBe(expected);
  });

  test("keeps https and same-site images, and http links", () => {
    expect(renderMarkdown("![map](HTTPS://example.com/map.png)")).toContain(
      '<img src="HTTPS://example.com/map.png" alt="map">',
    );
    expect(renderMarkdown("![crest](/campaigns/1/avatars/abc)")).toContain(
      '<img src="/campaigns/1/avatars/abc" alt="crest">',
    );
    expect(renderMarkdown("![rel](images/a.png)")).toContain('<img src="images/a.png" alt="rel">');
    expect(renderMarkdown("[site](http://example.com)")).toContain(
      '<a href="http://example.com">site</a>',
    );
    expect(renderMarkdown("[![map](http://example.com/m.png)](http://example.com)")).toBe(
      '<p><a href="http://example.com">map</a></p>\n',
    );
  });

  test("drops http images in blocks rendered for linked markdown", () => {
    const blocks = linkMarkdown("- ![old map](http://example.com/map.png)", null);
    expect(blocks).toEqual([{ type: "html", html: "<ul>\n<li>old map</li>\n</ul>\n" }]);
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

describe("safeUrl", () => {
  test.each([
    ["https://example.com", "https://example.com"],
    ["http://example.com", "http://example.com"],
    ["mailto:a@example.com", "mailto:a@example.com"],
    ["/campaigns/1", "/campaigns/1"],
    ["#at-12", "#at-12"],
    ["?tab=record", "?tab=record"],
    ["relative/page", "relative/page"],
    ["/path/with:colon", "/path/with:colon"],
    ["https://example.com/?a=1&amp;b=2", "https://example.com/?a=1&b=2"],
    ["https&colon;//example.com", "https://example.com"],
    ["/a b", "/ab"],
  ])("allows %j as %j", (url, expected) => expect(safeUrl(url)).toBe(expected));

  test.each([
    "javascript:alert(1)",
    " javascript:alert(1)",
    "\u0001javascript:alert(1)",
    "java\nscript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,x",
    "vbscript:x",
    "file:///etc/passwd",
    "java&unknown;script:alert(1)",
    "java%73cript:alert(1)",
    "\\\\evil.example",
    "/\\evil.example",
    ...ENCODED_SCHEMES,
  ])("refuses %j", (url) => expect(safeUrl(url)).toBeNull());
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
        for (const href of inlineLinks(block.children)) expectSafeUrl(href);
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
