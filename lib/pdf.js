// ---- uploaded PDFs: page counts, preparing pages for the book, and text for the EPUB ----
import fs from "node:fs";
import path from "node:path";
import { findTool, run } from "./tools.js";

export const UNREADABLE_PDF = "This PDF can't be read. It may be damaged or need a password to open.";

export async function countPdfPages(file) {
  try {
    if (findTool("pdfinfo")) {
      const m = /^Pages:\s*(\d+)/m.exec((await run("pdfinfo", [file], { timeoutMs: 15_000 })).out);
      if (m) return Number(m[1]);
    }
    if (findTool("qpdf")) {
      return Number((await run("qpdf", ["--show-npages", file], { okCodes: [0, 3], timeoutMs: 15_000 })).out.trim()) || null;
    }
  } catch { /* damaged or password-protected */ }
  return null;
}

// Copy a PDF into the workspace in a form LaTeX can include. Form entries and highlights live in
// annotations, which LaTeX drops, so they are drawn onto the page first.
export async function preparePdfPages(src, dest) {
  const pages = await countPdfPages(src);
  if (!pages) throw new Error(UNREADABLE_PDF);
  const attempts = [["--flatten-rotation", "--generate-appearances", "--flatten-annotations=all"], []]; // older qpdf lacks some flags
  if (findTool("qpdf")) {
    for (const flags of attempts) {
      try {
        await run("qpdf", ["--decrypt", ...flags, src, dest], { okCodes: [0, 3], timeoutMs: 60_000 });
        return pages;
      } catch { /* try the simpler form */ }
    }
  }
  await fs.promises.copyFile(src, dest);
  return pages;
}

const decodeEntities = s => s.replace(/&(?:lt|gt|quot|amp|apos|#39);/g, e => ({ "&lt;": "<", "&gt;": ">", "&quot;": '"', "&amp;": "&", "&apos;": "'", "&#39;": "'" }[e]));
const median = nums => nums.length ? [...nums].sort((a, b) => a - b)[Math.floor(nums.length / 2)] : 0;

// Parse `pdftotext -bbox-layout` output into pages -> blocks -> lines with positions
export function parseBboxLayout(xml) {
  const pages = [];
  let page, block, line;
  for (const raw of xml.split("\n")) {
    const tag = /^\s*<(\w+)/.exec(raw)?.[1];
    const num = name => Number(new RegExp(`\\b${name}="([\\d.-]+)"`).exec(raw)?.[1] || 0);
    if (tag === "page") pages.push(page = { height: num("height"), blocks: [] });
    else if (tag === "block" && page) page.blocks.push(block = { lines: [] });
    else if (tag === "line" && block) block.lines.push(line = { x: num("xMin"), y0: num("yMin"), y1: num("yMax"), words: [] });
    else if (tag === "word" && line) line.words.push(decodeEntities(/>([\s\S]*?)<\/word>/.exec(raw)?.[1] || ""));
  }
  for (const p of pages) for (const b of p.blocks) {
    for (const l of b.lines) l.text = l.words.join(" ").replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
    b.lines = b.lines.filter(l => l.text);
  }
  return pages;
}

// Drop page numbers and headers/footers that repeat from page to page
function removeRunningLines(pages) {
  const inMargin = (l, p) => l.y1 < p.height * 0.1 || l.y0 > p.height * 0.9;
  const key = l => l.text.replace(/\d+/g, "#").toLowerCase();
  const counts = new Map();
  for (const p of pages) {
    const keys = new Set(p.blocks.flatMap(b => b.lines).filter(l => inMargin(l, p)).map(key));
    for (const k of keys) counts.set(k, (counts.get(k) || 0) + 1);
  }
  const needed = Math.max(3, pages.length * 0.4);
  for (const p of pages) for (const b of p.blocks) {
    b.lines = b.lines.filter(l => !(inMargin(l, p) && (/^\W*(?:page\s+)?\d{1,4}(?:\s+of\s+\d+)?\W*$/i.test(l.text) || counts.get(key(l)) >= needed)));
  }
}

const KEEP_HYPHEN_AFTER = /(?:^|[\s("“‘—-])(?:anti|self|non|post|pre|ex|co|so|well|semi|multi|mid|neo|pro|quasi|cross|half|all|high|low|long|short|\d+)-$/i;

// Join wrapped lines, undoing end-of-line hyphenation but keeping real hyphens ("anti-immigrant")
export function joinLines(lines, vocabulary = new Set()) {
  let text = "";
  for (const line of lines) {
    if (/\p{L}-$/u.test(text) && /^\p{Ll}/u.test(line)) {
      const first = /(\p{L}+)-$/u.exec(text)[1].toLowerCase();
      const second = /^\p{L}+/u.exec(line)[0].toLowerCase();
      const inUrl = /[/@]\S*-$/.test(text);
      const keep = inUrl || vocabulary.has(`${first}-${second}`) || (KEEP_HYPHEN_AFTER.test(text) && !vocabulary.has(first + second));
      text = (keep ? text : text.slice(0, -1)) + line;
    } else if (/\p{L}-$/u.test(text)) {
      text += line; // "Self-" + "Expression"
    } else {
      text += (text ? " " : "") + line;
    }
  }
  return text;
}

// Rebuild paragraphs from the page layout. Returns [{ text, heading }].
export function layoutToParagraphs(pages) {
  removeRunningLines(pages);
  const allLines = pages.flatMap(p => p.blocks.flatMap(b => b.lines));
  const bodySize = median(allLines.filter(l => l.text.length > 30).map(l => l.y1 - l.y0)) || median(allLines.map(l => l.y1 - l.y0));
  const vocabulary = new Set(allLines.flatMap(l => l.text.toLowerCase().match(/\p{L}+(?:-\p{L}+)*/gu) || []));

  const chunks = []; // { lines, size }
  for (const p of pages) for (const b of p.blocks) {
    if (!b.lines.length) continue;
    const left = median(b.lines.map(l => l.x));
    let current = null;
    for (const l of b.lines) {
      const prev = current?.lines.at(-1);
      const indented = prev && l.x - left > 6 && /[.!?:”"'’)\]]$/.test(prev);
      if (!current || indented) chunks.push(current = { lines: [], size: l.y1 - l.y0 });
      current.lines.push(l.text);
    }
  }

  const paragraphs = [];
  for (const c of chunks) {
    const text = joinLines(c.lines, vocabulary);
    const heading = c.size > bodySize * 1.25 && text.length < 200;
    const prev = paragraphs.at(-1);
    // A sentence that runs over a page or column break is one paragraph
    if (prev && !prev.heading && !heading && !/[.!?:;”"’)\]]$/.test(prev.text) && /^[\p{Ll}(]/u.test(text)) {
      prev.text = joinLines([prev.text, text], vocabulary);
    } else {
      paragraphs.push({ text, heading });
    }
  }
  return paragraphs;
}

// Paragraphs of a PDF, or null if it has no usable text layer (a scan)
export async function extractPdfParagraphs(file) {
  if (!findTool("pdftotext")) return null;
  const { out } = await run("pdftotext", ["-bbox-layout", "-enc", "UTF-8", file, "-"], { timeoutMs: 60_000 });
  const pages = parseBboxLayout(out);
  const paragraphs = layoutToParagraphs(pages);
  const letters = paragraphs.reduce((n, p) => n + (p.text.match(/[\p{L}\p{N}]/gu)?.length || 0), 0);
  return letters >= 25 * Math.max(1, pages.length) ? paragraphs : null;
}

// Pictures of each page, for scans. Returns filenames inside workdir.
export async function renderPdfPages(file, workdir, prefix, maxPages = 100) {
  if (!findTool("pdftoppm")) return [];
  await run("pdftoppm", ["-jpeg", "-jpegopt", "quality=80", "-r", "120", "-l", String(maxPages), file, path.join(workdir, prefix)], { timeoutMs: 180_000 });
  return (await fs.promises.readdir(workdir)).filter(f => f.startsWith(`${prefix}-`) && f.endsWith(".jpg")).sort();
}
