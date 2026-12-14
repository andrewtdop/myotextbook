import test from "node:test";
import assert from "node:assert/strict";
import { normalizeContent, sameTitle, escapeLatex, smarten, header, para, textInlines, plainText, collect } from "../lib/ast.js";
import { extractMainFromHtml, prepareHtmlForPandoc } from "../lib/html.js";
import { joinLines, layoutToParagraphs, parseBboxLayout } from "../lib/pdf.js";
import { cleanFileName } from "../lib/filenames.js";
import { sniffImage } from "../lib/images.js";

const p = t => para(textInlines(t));
const headings = blocks => blocks.filter(b => b.t === "Header").map(b => [b.c[0], plainText(b)]);

test("a heading that repeats the item title is dropped, so the contents list it once", () => {
  const title = "George Washington's Proclamation on the Whiskey Rebellion";
  const out = normalizeContent([header(1, "George Washington’s Proclamation on the Whiskey Rebellion"), p("August 7, 1794")], { title });
  assert.deepEqual(headings(out), []);
  assert.equal(plainText(out), "August 7, 1794");
});

test("a page's own headings always sit below the item title", () => {
  const out = normalizeContent([header(1, "Bacon's Declaration"), header(3, "July 30, 1676"), header(2, "The Declaration")], { title: "Bacon's Manifesto" });
  assert.deepEqual(headings(out), [[2, "Bacon’s Declaration"], [4, "July 30, 1676"], [3, "The Declaration"]]);
});

test("heading ids are unique per item and dead internal links become plain text", () => {
  const link = (t, u) => ({ t: "Link", c: [["", [], []], textInlines(t), [u, ""]] });
  const out = normalizeContent([header(2, "References", "refs"), para(link("ok", "#refs"), link("gone", "#nope"), link("bad", "javascript:alert(1)"))], { idPrefix: "s3-" });
  assert.equal(out[0].c[1][0], "s3-h1");
  assert.deepEqual(collect(out, "Link").map(l => l.c[2][0]), ["#s3-h1"]);
});

test("raw LaTeX and HTML never survive, and deep lists are flattened for LaTeX", () => {
  let list = [p("deep")];
  for (let i = 0; i < 7; i++) list = [{ t: "BulletList", c: [list] }];
  const out = normalizeContent([{ t: "RawBlock", c: ["latex", "\\input{/etc/passwd}"] }, ...list]);
  assert.equal(collect(out, "RawBlock").length, 0);
  assert.equal(collect(out, "BulletList").length, 4);
  assert.match(plainText(out), /deep/);
});

test("titles compare without case, punctuation, or site names", () => {
  assert.ok(sameTitle("The Whiskey Rebellion", "The Whiskey Rebellion | Battlefield Trust"));
  assert.ok(!sameTitle("The Whiskey Rebellion", "The Whiskey Rebellion in Pennsylvania"));
  assert.ok(!sameTitle("", ""));
});

test("LaTeX special characters are escaped", () => {
  assert.equal(escapeLatex("50% & \\input{x} #1_a"), "50\\% \\& \\textbackslash{}input\\{x\\} \\#1\\_a");
  assert.equal(smarten(`"It's"`), "“It’s”");
});

test("download names are the project name, made safe", () => {
  assert.equal(cleanFileName("1483 reader test", "pdf"), "1483 reader test.pdf");
  assert.equal(cleanFileName("  HIST 1483: A/B \"draft\"  ", "epub"), "HIST 1483 A B draft.epub");
  assert.equal(cleanFileName("Historia de España", "pdf"), "Historia de España.pdf");
  assert.equal(cleanFileName("../../etc", "pdf"), "etc.pdf");
  assert.equal(cleanFileName("???", "pdf"), "Untitled.pdf");
  assert.equal(cleanFileName("con", "pdf"), "con project.pdf");
});

const article = body => `<html><head><title>T</title></head><body><article><h1>T</h1>${`<p>${"A long enough paragraph of real article text. ".repeat(6)}</p>`.repeat(4)}${body}</article></body></html>`;

test("sentences that mention 'more from' or 'sources' are kept; site labels are removed", () => {
  const { html } = extractMainFromHtml(article(`
    <p>He learned more from his father than from any of the other sources.</p>
    <ul><li>Rye</li><li>Barley</li></ul>
    <p>Share this article</p><h3>Related Articles</h3>`), "https://example.org/a");
  assert.match(html, /learned more from his father/);
  assert.match(html, /Barley/);
  assert.doesNotMatch(html, /Share this|Related Articles/);
});

test("share buttons and tracking pixels are removed from saved pages too", () => {
  const html = prepareHtmlForPandoc(`<div><a href="https://classroom.google.com/share?url=x"><img src="https://e.org/i.png"> Share to Google Classroom Added by 49 Educators</a></div><p>Text<img src="https://e.org/p.gif" width="1" height="1"></p><script>x</script>`);
  assert.equal(html.trim(), "<p>Text</p>");
});

test("wrapped PDF lines are joined with the right hyphens", () => {
  assert.equal(joinLines(["the increasing power of anti-", "immigrant parties"]), "the increasing power of anti-immigrant parties");
  assert.equal(joinLines(["no addi-", "tional taxes"]), "no additional taxes");
  assert.equal(joinLines(["Materialist and Self-", "Expression values"]), "Materialist and Self-Expression values");
  assert.equal(joinLines(["https://e.org/the-populism-of-", "donald.html"]), "https://e.org/the-populism-of-donald.html");
});

test("PDF page numbers and running headers are dropped; split sentences are rejoined", () => {
  const word = (t, y) => `<block xMin="50" yMin="${y}" xMax="500" yMax="${y + 10}">\n<line xMin="50" yMin="${y}" xMax="500" yMax="${y + 10}">\n${t.split(" ").map(w => `<word xMin="50" yMin="${y}" xMax="60" yMax="${y + 10}">${w}</word>`).join("\n")}\n</line>\n</block>`;
  const page = (n, body) => `<page width="600" height="800">\n<flow>\n${word("Journal of Examples", 20)}\n${word(body, 400)}\n${word(String(n), 770)}\n</flow>\n</page>`;
  const xml = [page(1, "A sentence that runs &amp; carries on"), page(2, "over the page break."), page(3, "A new paragraph of text.")].join("\n");
  assert.deepEqual(layoutToParagraphs(parseBboxLayout(xml)).map(x => x.text), ["A sentence that runs & carries on over the page break.", "A new paragraph of text."]);
});

test("images are identified by content, not by name", () => {
  assert.equal(sniffImage(Buffer.from("<!doctype html><html>not an image</html>")), null);
  assert.equal(sniffImage(Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>')), "svg");
  assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), "jpeg");
});
