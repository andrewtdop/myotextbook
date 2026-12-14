// ---- working with Pandoc's JSON document tree ----
// Content is cleaned and assembled as a tree rather than as Markdown text. Titles and fetched
// pages therefore can't be misread as Markdown, HTML, or LaTeX commands.

// Straight quotes to typographic ones, as Pandoc's "smart" option does for page content
export const smarten = text => String(text ?? "")
  .replace(/(^|[\s([{—–-])"/g, "$1“").replace(/"/g, "”")
  .replace(/(^|[\s([{—–“-])'(?!\d0s)/g, "$1‘").replace(/'/g, "’");

export const str = text => ({ t: "Str", c: text });
export const textInlines = text => smarten(text).split(/\s+/).filter(Boolean).flatMap((w, i) => (i ? [{ t: "Space" }, str(w)] : [str(w)]));
export const para = (...inlines) => ({ t: "Para", c: inlines.flat() });
export const strong = text => ({ t: "Strong", c: textInlines(text) });
export const emph = text => ({ t: "Emph", c: textInlines(text) });
export const header = (level, text, id = "") => ({ t: "Header", c: [level, [id, [], []], textInlines(text)] });
export const rawLatex = tex => ({ t: "RawBlock", c: ["latex", tex] });
export const link = url => ({ t: "Link", c: [["", [], []], [str(url)], [url, ""]] });
export const image = (src, alt = "", attrs = []) => ({ t: "Image", c: [["", [], attrs], textInlines(alt), [src, ""]] });
// `figures` is false for Pandoc 2.x (no Figure node) and for Markdown output
export function figure(img, captionBlocks, figures) {
  if (figures) return [{ t: "Figure", c: [["", [], []], [null, captionBlocks], [{ t: "Plain", c: [img] }]] }];
  return [para(img), ...captionBlocks.map(b => (b.t === "Plain" ? { t: "Para", c: b.c } : b))];
}

const isNode = x => x && typeof x === "object" && typeof x.t === "string";

// Bottom-up rewrite. fn(node) returns undefined to keep the node, or an array to put in its place.
export function mapNodes(x, fn) {
  if (Array.isArray(x)) {
    const out = [];
    for (const item of x) {
      const mapped = mapNodes(item, fn);
      const replacement = isNode(mapped) ? fn(mapped) : undefined;
      if (replacement) out.push(...replacement);
      else out.push(mapped);
    }
    return out;
  }
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, mapNodes(v, fn)]));
  return x;
}

export function plainText(x) {
  if (Array.isArray(x)) return x.map(plainText).join("");
  if (!isNode(x)) return "";
  switch (x.t) {
    case "Str": return x.c;
    case "Space": case "SoftBreak": case "LineBreak": return " ";
    case "Code": case "Math": return x.c[1];
    case "Note": return "";
    case "Quoted": case "Cite": case "Span": case "Link": case "Image": return plainText(x.c[1]);
    case "Header": return plainText(x.c[2]);
    default: return plainText(x.c);
  }
}

export function collect(x, type, found = []) {
  if (Array.isArray(x)) x.forEach(i => collect(i, type, found));
  else if (x && typeof x === "object") {
    if (x.t === type) found.push(x);
    Object.values(x).forEach(v => collect(v, type, found));
  }
  return found;
}

const comparable = s => String(s ?? "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

// Same title, ignoring case, punctuation, and a trailing site name ("Title | Site")
export function sameTitle(a, b) {
  const x = comparable(a), y = comparable(b);
  if (!x || !y) return false;
  const withoutSite = s => comparable(String(s).split(/\s+[|–—-]\s+/)[0]);
  return x === y || withoutSite(a) === y || x === withoutSite(b);
}

const LISTS = new Set(["BulletList", "OrderedList"]);
// LaTeX refuses lists nested more than four deep; put deeper ones in their parent item
function limitListDepth(blocks, depth = 0) {
  return blocks.flatMap(b => {
    if (b.t === "BlockQuote") return [{ ...b, c: limitListDepth(b.c, depth) }];
    if (!LISTS.has(b.t)) return [b];
    const items = b.t === "BulletList" ? b.c : b.c[1];
    if (depth >= 4) return items.flatMap(i => limitListDepth(i, depth));
    const limited = items.map(i => limitListDepth(i, depth + 1));
    return [{ ...b, c: b.t === "BulletList" ? limited : [b.c[0], limited] }];
  });
}

const tableRows = t => [...t.c[3][1], ...t.c[4].flatMap(body => [...body[2], ...body[3]]), ...t.c[5][1]];
const cellBlocks = cell => cell[4];

function fixTable(table) {
  const [, caption, colspecs] = table.c;
  const rows = tableRows(table);
  if (!rows.length || !colspecs.length) return [];
  const captionBlocks = caption[1].map(b => (b.t === "Plain" ? { t: "Para", c: b.c } : b));
  // Old sites lay pages out with tables; a single column or row isn't tabular data
  if (colspecs.length === 1 || (rows.length === 1 && !table.c[3][1].length)) {
    return [...captionBlocks, ...rows.flatMap(r => r[1].flatMap(cellBlocks))];
  }
  // Figures and nested tables can't sit inside a LaTeX table cell
  const inner = mapNodes(table.c.slice(3), n => {
    if (n.t === "Figure") return [...n.c[2], ...n.c[1][1]];
    if (n.t === "Table") return tableRows(n).map(r => para(r[1].flatMap((cell, i) => [...(i ? [str(" ")] : []), ...textInlines(plainText(cellBlocks(cell)))])));
  });
  // Without widths, long cells run off the page; share the line in proportion to the text
  const longest = colspecs.map(() => 1), longestWord = colspecs.map(() => 1);
  for (const r of rows) {
    let col = 0;
    for (const cell of r[1]) {
      const span = cell[3] || 1;
      if (span === 1 && col < longest.length) {
        const cellText = cellBlocks(cell).map(plainText).join(" ");
        longest[col] = Math.max(longest[col], cellText.length);
        longestWord[col] = Math.max(longestWord[col], ...cellText.split(/\s+/).map(w => w.length));
      }
      col += span;
    }
  }
  let specs = colspecs.map(([align]) => [align, { t: "ColWidthDefault" }]);
  if (longest.reduce((a, b) => a + b, 0) > 75) {
    const weights = longest.map((n, i) => Math.min(60, Math.max(4, n, Math.min(20, longestWord[i] + 2)) ** 0.8));
    const total = weights.reduce((a, b) => a + b, 0);
    specs = colspecs.map(([align], i) => [align, { t: "ColWidth", c: weights[i] / total }]);
  }
  return [{ ...table, c: [["", [], []], caption, specs, ...inner] }];
}

// Clean one item's content so it fits under the item's own heading (level 1):
//  * drop a heading that just repeats the item's title (it would be listed twice in the contents)
//  * shift the remaining headings so the top one is level 2
//  * remove raw HTML/LaTeX, layout wrappers, and links that go nowhere
export function normalizeContent(blocks, { title = "", idPrefix = "", figures = true } = {}) {
  let out = mapNodes(blocks, n => {
    switch (n.t) {
      case "RawBlock": case "RawInline": return [];
      // Thin and zero-width spaces have no shape in the PDF font
      case "Str": return [str(n.c.replace(/[\u2000-\u200A\u202F\u205F]/g, "\u00A0").replace(/[\u00AD\u200B-\u200F\u2060\uFEFF]/g, ""))];
      case "Div": case "Span": return n.c[1];
      case "Cite": return n.c[1];
      case "Image": {
        const [, alt, [src]] = n.c;
        if (!src) return [];
        // Keep only a sensible explicit width; heights and CSS classes distort pictures in print
        const width = n.c[0][2].find(([k, v]) => k === "width" && /^\d+(\.\d+)?(px|%)?$/.test(v));
        return [{ t: "Image", c: [["", [], width ? [width] : []], textInlines(plainText(alt)), [src, ""]] }];
      }
      case "Link": {
        const url = n.c[2][0];
        if (!n.c[1].length) return [];
        if (!/^(https?:|mailto:|#)/i.test(url)) return n.c[1];
        return [{ t: "Link", c: [["", [], []], n.c[1], [url, ""]] }];
      }
      case "Table": return fixTable(n);
      case "Code": return [{ t: "Code", c: [["", [], []], n.c[1]] }];
      case "CodeBlock": return [{ t: "CodeBlock", c: [["", [], []], n.c[1]] }];
      case "Figure": {
        const blocksIn = n.c[2], caption = n.c[1][1];
        const imgs = collect(blocksIn, "Image");
        if (imgs.length !== 1 || plainText(blocksIn.filter(b => !collect(b, "Image").length)).trim()) return [...blocksIn, ...caption];
        return figure(imgs[0], caption, figures);
      }
    }
  });
  out = limitListDepth(out).map(b => (b.t === "Plain" ? { t: "Para", c: b.c } : b));

  // Headings: tidy their text, and turn ones buried in quotes, lists, or tables into bold text
  out = out.flatMap(b => {
    if (b.t !== "Header") {
      return mapNodes([b], n => (n.t === "Header" ? [para({ t: "Strong", c: n.c[2] })] : undefined));
    }
    const inlines = mapNodes(b.c[2], n => {
      if (n.t === "Image" || n.t === "Note") return [];
      if (n.t === "Link") return n.c[1];
      if (n.t === "LineBreak" || n.t === "SoftBreak") return [{ t: "Space" }];
    });
    return plainText(inlines).trim() ? [{ t: "Header", c: [b.c[0], [b.c[1][0], [], []], inlines] }] : [];
  });

  const firstHeading = out.findIndex(b => b.t === "Header");
  if (firstHeading >= 0 && sameTitle(plainText(out[firstHeading]), title)) out.splice(firstHeading, 1);

  const headings = out.filter(b => b.t === "Header");
  const top = Math.min(...headings.map(h => h.c[0]));
  // Ids must be unique across the whole book: every Wikipedia article has "References"
  const ids = new Map();
  headings.forEach((h, i) => {
    const newId = `${idPrefix}h${i + 1}`;
    if (h.c[1][0]) ids.set(h.c[1][0], newId);
    h.c[0] = Math.min(6, h.c[0] - top + 2);
    h.c[1] = [newId, [], []];
  });
  out = mapNodes(out, n => {
    if (n.t !== "Link" || !n.c[2][0].startsWith("#")) return undefined;
    const target = ids.get(decodeURIComponentSafe(n.c[2][0].slice(1)));
    return target ? [{ t: "Link", c: [n.c[0], n.c[1], [`#${target}`, ""]] }] : n.c[1];
  });

  // A picture alone in a paragraph becomes a centred figure; empty paragraphs go
  return out.flatMap(b => {
    if (b.t !== "Para") return [b];
    const content = b.c.filter(i => !["Space", "SoftBreak", "LineBreak"].includes(i.t));
    if (!content.length) return [];
    if (content.length === 1 && content[0].t === "Image") return figure(content[0], [], figures);
    return [{ t: "Para", c: trimBreaks(b.c) }];
  });
}

function trimBreaks(inlines) {
  const isBreak = i => i && ["Space", "SoftBreak", "LineBreak"].includes(i.t);
  let a = 0, z = inlines.length;
  while (isBreak(inlines[a])) a++;
  while (z > a && isBreak(inlines[z - 1])) z--;
  return inlines.slice(a, z);
}

function decodeURIComponentSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function escapeLatex(s) {
  const map = { "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "$": "\\$", "&": "\\&", "#": "\\#", "%": "\\%", "_": "\\_", "^": "\\textasciicircum{}", "~": "\\textasciitilde{}" };
  return String(s ?? "").replace(/[\p{Cc}\s]+/gu, " ").replace(/[\\{}$&#%_^~]/g, c => map[c]).trim();
}
