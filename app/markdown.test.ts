import { expect, open, test } from "nsh/test";
import { parseHubMarkdown } from "./markdown";

const TABLE = "| a | b |\n|---|---|\n| 1 | 2 |";

const kinds = (text: string) => parseHubMarkdown(text).blocks.map((b) => b.type);

test("single newlines become hard breaks", () => {
  const doc = parseHubMarkdown("one\ntwo\n\nthree");
  expect(doc.blocks[0]).toEqual({ type: "paragraph", content: [
    { type: "text", text: "one" }, { type: "break" }, { type: "text", text: "two" },
  ] });
  expect(doc.blocks.length).toBe(2);
});

test("tables still parse, right under a line or between paragraphs", () => {
  expect(kinds(`Summary\n\n${TABLE}\n\nafter`)).toEqual(["paragraph", "table", "paragraph"]);
  expect(kinds("a | b\n:-- | --:\n1 | 2")).toEqual(["table"]);
  expect(kinds(`Summary:\n${TABLE}`)).toEqual(["paragraph", "table"]);
  expect(JSON.stringify(parseHubMarkdown(`Summary:\n${TABLE}`))).not.toContain("\\");
});

test("a rule under a line is a heading or a rule, not a table", () => {
  expect(kinds("title | x\n---\ntext")).not.toContain("table");
});

test("a table in a code fence is left alone", () => {
  const doc = parseHubMarkdown(`\`\`\`\n${TABLE}\n\`\`\``);
  expect(kinds(`\`\`\`\n${TABLE}\n\`\`\``)).toEqual(["codeBlock"]);
  expect(JSON.stringify(doc)).toContain(JSON.stringify(TABLE).slice(1, -1));
});

const RELEASE = `<details>
<summary>Contributors</summary>

@huacnlee @mizoreww

</details>

<details>
<summary>What's Changed</summary>

* Fix text width in https://github.com/longbridge/gpui-fast/pull/132

</details>`;

test("release notes render HTML disclosures without injected backslashes", () => {
  for (const report of [false, true]) {
    const doc = parseHubMarkdown(RELEASE, report);
    expect(doc.blocks.length).toBe(2);
    expect(doc.blocks[0].type).toBe("details");
    expect(doc.blocks[1].type).toBe("details");
    expect(JSON.stringify(doc)).not.toContain("\\");
    expect(JSON.stringify(doc)).toContain("Contributors");
    expect(JSON.stringify(doc)).toContain("@huacnlee @mizoreww");
  }
});

test("HTML attributes and inline formatting survive without URL rewriting", () => {
  const doc = parseHubMarkdown('<a href="https://example.com/release">Release</a> <strong>ready</strong>', true);
  expect(doc.blocks).toEqual([{ type: "paragraph", content: [
    { type: "link", url: "https://example.com/release", content: [{ type: "text", text: "Release" }] },
    { type: "text", text: " " },
    { type: "strong", content: [{ type: "text", text: "ready" }] },
  ] }]);
});

test("chat still breaks lines and stops bare URLs at Chinese punctuation", () => {
  const doc = parseHubMarkdown("one\ntwo\n\nhttps://github.com/longbridge/nsh/pull/1：说明");
  expect(doc.blocks[0]).toEqual({ type: "paragraph", content: [
    { type: "text", text: "one" }, { type: "break" }, { type: "text", text: "two" },
  ] });
  expect(JSON.stringify(doc)).toContain('"url":"https://github.com/longbridge/nsh/pull/1"');
});

test("block boundaries do not acquire literal backslashes", () => {
  for (const report of [false, true]) {
    const doc = parseHubMarkdown("# Title\ntext\n---\nafter\n\n| a | b |\n|---|---|\n| 1 | 2 |", report);
    expect(JSON.stringify(doc)).not.toContain("\\");
    expect(doc.blocks[0].type).toBe("heading");
    expect(doc.blocks[doc.blocks.length - 1].type).toBe("table");
  }
});

test("report code, escaped punctuation and preformatted HTML remain literal", () => {
  const source = '```text\nC:\\Users\\jason\n<details>\n```\n\n\\*literal\\*\n\n<pre>one\n  two</pre>';
  const doc = parseHubMarkdown(source, true);
  expect(JSON.stringify(doc)).toContain('C:\\\\Users\\\\jason');
  expect(JSON.stringify(doc)).toContain('<details>');
  expect(JSON.stringify(doc)).toContain('*literal*');
  expect(JSON.stringify(parseHubMarkdown('```text\nC:\\Users\\jason\n```'))).toContain('C:\\\\Users\\\\jason');
});

test("HTML scripts and embedded pages are not rendered as active content", () => {
  const doc = parseHubMarkdown('<div>Hello<script>alert("bad")</script><iframe src="https://example.com">hidden</iframe></div>', true);
  expect(JSON.stringify(doc)).toContain("Hello");
  expect(JSON.stringify(doc)).not.toContain("alert");
  expect(JSON.stringify(doc)).not.toContain("iframe");
  expect(JSON.stringify(doc)).not.toContain("hidden");
});

test("release disclosures can be opened and closed", async () => {
  const app = await open("./fixtures/Markdown.tsx");
  expect(app.shows("Contributors")).toBe(true);
  expect(app.shows("@huacnlee @mizoreww @wabzqem")).toBe(false);
  await app.press("Contributors");
  expect(app.shows("@huacnlee @mizoreww @wabzqem")).toBe(true);
  await app.press("Contributors");
  expect(app.shows("@huacnlee @mizoreww @wabzqem")).toBe(false);
});
