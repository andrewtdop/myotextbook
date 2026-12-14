// ---- export pipeline: project items -> one PDF, EPUB, or Markdown file ----
// Every item becomes a list of blocks in Pandoc's document tree. The blocks are joined and
// rendered once, so the contents page, page numbers, and bookmarks cover the whole book,
// appended PDFs included.
import fs from "node:fs";
import path from "node:path";
import { nanoid } from "nanoid";
import { findTool, run, mapLimit } from "./tools.js";
import { cleanFileName } from "./filenames.js";
import { saveEmbeddableImage } from "./images.js";
import { UNREADABLE_PDF, countPdfPages, preparePdfPages, extractPdfParagraphs, renderPdfPages } from "./pdf.js";
import {
  escapeHtml, isWikipedia, wikipediaTitleFromUrl, normalizeUrlMaybe, robotsMetaDirectives,
  cleanWikipediaHtml, extractMainFromHtml, prepareHtmlForPandoc
} from "./html.js";
import {
  collect, emph, escapeLatex, figure, header, image, link, mapNodes, normalizeContent, para, plainText, rawLatex, smarten, str, strong, textInlines
} from "./ast.js";

const MAX_IMAGES_PER_ITEM = 60;
const PDF_ENGINES = ["tectonic", "xelatex"];
const EXTENSIONS = { pdf: "pdf", epub: "epub", markdown: "md" };
const IMAGE_ACCEPT = "image/avif,image/webp,image/png,image/svg+xml,image/*;q=0.8,*/*;q=0.5";
const BOT_PROTECTION_MESSAGE = "This site uses bot protection and can't be fetched automatically. Save the page as a PDF in your browser and upload it instead.";
// Old versions stored this text in place of a page they couldn't fetch
const LEGACY_BOT_MARKER = /^Bot protection detected:/;
// Pandoc Markdown without math, so "$54 million ... $25 million" isn't read as a formula
const SAVED_FORMAT = "gfm-tex_math_dollars-tex_math_gfm";

const EPUB_CSS = `body { line-height: 1.5; widows: 2; orphans: 2; }
h1, h2, h3, h4 { line-height: 1.2; break-after: avoid; }
img { max-width: 100%; height: auto; }
figure { margin: 1em 0; text-align: center; break-inside: avoid; }
figcaption { font-size: .9em; margin-top: .4em; }
blockquote { margin: 1em 1.5em; }
table { border-collapse: collapse; margin: 1em 0; font-size: .9em; }
th, td { border: 1px solid; padding: .3em .5em; vertical-align: top; text-align: left; }
pre { white-space: pre-wrap; }
a { overflow-wrap: anywhere; }
h1.title, p.subtitle, p.author, p.date { text-align: center; }
`;

const LATEX_HEADER = `\\usepackage{pdfpages}
\\usepackage{float}
\\floatplacement{figure}{H}
\\usepackage{caption}
\\captionsetup{labelformat=empty,font=small}
% Computer Modern Unicode looks like the default font and adds Greek and Cyrillic
\\IfFontExistsTF{cmunrm.otf}{\\setmainfont{cmun}[Extension=.otf,UprightFont=*rm,BoldFont=*bx,ItalicFont=*ti,BoldItalicFont=*bi]}{}
\\IfFontExistsTF{latinmodern-math.otf}{\\newfontfamily\\symbolfont{latinmodern-math.otf}}{\\newcommand\\symbolfont{}}
\\clubpenalty=10000
\\widowpenalty=10000
`;

// Arrows and math signs in ordinary text come from the math font; the text font lacks most of them
const SYMBOLS = /([\u2190-\u22FF\u25A0-\u25FF])/;
const drawSymbols = blocks => mapNodes(blocks, n => (n.t === "Str" && SYMBOLS.test(n.c)
  ? n.c.split(SYMBOLS).filter(Boolean).map(part => (SYMBOLS.test(part)
    ? { t: "RawInline", c: ["latex", `{\\symbolfont\\symbol{${part.codePointAt(0)}}}`] } : str(part)))
  : undefined));

// Tables with many columns get smaller type in the PDF so the columns don't run together
function shrinkWideTable(block) {
  const columns = block.t === "Table" ? block.c[2].length : 0;
  if (columns < 7) return [block];
  return [rawLatex(`{\\${columns > 10 ? "tiny" : "footnotesize"}\\setlength{\\tabcolsep}{2pt}`), block, rawLatex("}")];
}

const today = () => new Date().toISOString().slice(0, 10);

let pandocInfo = null;
// { major, api } of the installed Pandoc. The tree must be labelled with the matching API version.
async function getPandoc() {
  if (pandocInfo) return pandocInfo;
  if (!findTool("pandoc")) throw new Error("Pandoc isn't installed on the server, so exports can't run.");
  const { out: version } = await run("pandoc", ["--version"]);
  const { out: empty } = await run("pandoc", ["-f", "markdown", "-t", "json"], { input: "" });
  pandocInfo = { major: Number(/pandoc\S*\s+(\d+)/.exec(version)?.[1] || 2), api: JSON.parse(empty)["pandoc-api-version"] };
  return pandocInfo;
}

const parseBlocks = json => JSON.parse(json).blocks;

async function htmlToBlocks(html) {
  return parseBlocks((await run("pandoc", ["-f", "html+smart", "-t", "json"], { input: prepareHtmlForPandoc(html) })).out);
}

async function savedPageToHtml(markdown) {
  return (await run("pandoc", ["-f", SAVED_FORMAT, "-t", "html", "--wrap=none"], { input: markdown })).out;
}

/**
 * fetcher: the polite fetcher (lib/fetcher.js)
 * getPerson(username): { first_name, last_name, affiliation } or undefined
 * resolveUpload(local_path): absolute path of an uploaded file, or null
 */
export function createExporter({ fetcher, getPerson, resolveUpload, exportsDir, tmpDir }) {

  // ---- fetching ----
  // Uses the MediaWiki Core REST API. Wikimedia's API etiquette (identifying User-Agent, serial
  // requests) governs API use, so robots.txt (which disallows /w/ for crawlers) isn't consulted.
  async function fetchWikipedia(url) {
    const { title, lang, oldid } = wikipediaTitleFromUrl(url);
    if (!/^[a-z][a-z0-9-]{1,15}$/i.test(lang)) throw new Error(`Invalid Wikipedia language: ${lang}`);
    const base = `https://${lang}.wikipedia.org`;
    const endpoint = oldid
      ? `${base}/w/rest.php/v1/revision/${encodeURIComponent(oldid)}/html`
      : `${base}/w/rest.php/v1/page/${encodeURIComponent(title)}/html`;
    let res;
    try {
      res = await fetcher.fetchText(endpoint, { skipRobots: true, accept: "text/html" });
    } catch (err) {
      throw new Error(`Wikipedia could not provide "${title.replace(/_/g, " ")}": ${err.message}`);
    }
    const pageUrl = `${base}/wiki/${encodeURIComponent(title)}`;
    const etag = res.headers.get("etag");
    const revision = oldid || (etag ? etag.replace(/W\/"?|"?/g, "").split("/")[0] : null);
    return {
      html: cleanWikipediaHtml(res.text, pageUrl),
      warnings: [],
      wikipedia: { title: title.replace(/_/g, " "), url: pageUrl + (revision ? `?oldid=${revision}` : ""), revision }
    };
  }

  // Returns { html, warnings, wikipedia? }. Warnings are notices (robots.txt, noarchive) for the user.
  async function fetchPage(inputUrl) {
    const url = normalizeUrlMaybe(inputUrl);
    if (isWikipedia(url)) return fetchWikipedia(url);
    let res;
    try {
      res = await fetcher.fetchText(url);
    } catch (err) {
      // We deliberately don't try to get around bot protection
      if (err.code === "BOT_CHALLENGE") throw Object.assign(new Error(BOT_PROTECTION_MESSAGE), { status: 422 });
      throw err;
    }
    const type = (res.headers.get("content-type") || "").toLowerCase();
    if (type && !/html|xml|text\/plain/.test(type)) {
      throw new Error(`Expected a web page but got ${type.split(";")[0]}. Download the file and upload it instead.`);
    }
    const warnings = [...res.warnings];
    if (robotsMetaDirectives(res.text, res.headers).noarchive) {
      warnings.push(`${new URL(res.finalUrl).host} asks that copies of this page not be stored (noarchive/noindex)`);
    }
    const { html, title } = extractMainFromHtml(res.text, res.finalUrl);
    if (html.replace(/<[^>]*>/g, "").trim().length < 50) warnings.push(`Very little text was found on ${url}. Check this item in the export.`);
    return { html: `<article>${title ? `<h1>${escapeHtml(title)}</h1>` : ""}${html}</article>`, warnings };
  }

  // Fetch a page and return Markdown for items.cached_content. Pictures stay as remote links.
  async function cacheUrlContent(url) {
    const { html, warnings } = await fetchPage(url);
    const { out } = await run("pandoc", ["-f", "html", "-t", "gfm", "--strip-comments", "--wrap=none"], { input: html });
    return { content: out.replace(/\n{3,}/g, "\n\n").trim(), warnings };
  }

  async function readImage(src, workdir) {
    if (src.startsWith("data:")) {
      const m = /^data:[^,]*?(;base64)?,([\s\S]*)$/i.exec(src);
      return m ? Buffer.from(m[1] ? m[2] : decodeURIComponent(m[2]), m[1] ? "base64" : "utf8") : null;
    }
    if (/^https?:\/\//i.test(src)) return (await fetcher.politeFetch(src, { accept: IMAGE_ACCEPT, maxBytes: 25 * 1024 * 1024 })).body;
    const local = path.resolve(workdir, src); // pictures Pandoc extracted from a Word file
    return local.startsWith(workdir + path.sep) && fs.existsSync(local) ? fs.promises.readFile(local) : null;
  }

  // ---- one export ----
  async function exportProject(format, project, items, options = {}, onProgress = () => {}) {
    const { showPageNumbers = true, includeToc = true } = options;
    const pandoc = await getPandoc();
    const engines = format === "pdf" ? PDF_ENGINES.filter(findTool) : [];
    if (format === "pdf" && !engines.length) throw new Error("No PDF engine detected. Install tectonic or xelatex.");

    const figures = pandoc.major >= 3 && format !== "markdown";
    const workdir = await fs.promises.mkdtemp(path.join(tmpDir, `build-${project.id}-`));
    const failed = [], warnings = [], wikipediaCredits = [], sourceCredits = [];
    const totalSteps = items.length + 2;
    let step = 0;
    const tell = message => onProgress({ step: Math.min(step, totalSteps - 1), total: totalSteps, message });
    const report = message => { step++; tell(message); };

    // Download every picture in the blocks and point the tree at the local copies. Without this
    // Pandoc would fetch them itself, ignoring robots.txt, rate limits, and our User-Agent.
    async function localizeImages(blocks, title) {
      if (format === "markdown") { // a lone .md file can only carry links
        return mapNodes(blocks, n => (n.t === "Image" && !/^https?:/i.test(n.c[2][0]) ? [emph(`[Image: ${plainText(n.c[1]) || "not included in Markdown"}]`)] : undefined));
      }
      const sources = [...new Set(collect(blocks, "Image").map(n => n.c[2][0]))];
      const wanted = sources.slice(0, MAX_IMAGES_PER_ITEM);
      const files = new Map();
      let tried = 0;
      await mapLimit(wanted, 4, async src => {
        try {
          const data = await readImage(src, workdir);
          if (data) files.set(src, await saveEmbeddableImage(data, workdir));
        } catch (err) {
          console.warn(`⚠ Image skipped (${src.slice(0, 200)}): ${err.message}`);
        }
        // Sites are asked for one picture a second, so a long article needs a sign of life
        if (++tried % 5 === 0) tell(`Collecting pictures for ${title}: ${tried} of ${wanted.length}`);
      });
      const missing = sources.length - [...files.values()].filter(Boolean).length;
      if (missing) warnings.push(`${missing} picture${missing === 1 ? "" : "s"} could not be included.`);
      return mapNodes(blocks, n => {
        if (n.t === "Image") {
          const [attr, alt, [src]] = n.c;
          const file = files.get(src);
          if (file) return [{ t: "Image", c: [attr, alt, [file, ""]] }];
          return alt.length ? [{ t: "Emph", c: [str("["), ...alt, str("]")] }] : [];
        }
        // A figure whose picture is missing keeps its caption as ordinary text
        if (n.t === "Figure" && !collect(n.c[2], "Image").length) return n.c[1][1].map(b => ({ t: "Para", c: b.c }));
      });
    }

    const content = async (it, i, blocks) => {
      const normal = normalizeContent(blocks, { title: it.title, idPrefix: `s${i + 1}-`, figures });
      const local = await localizeImages(normal, it.title);
      return [header(1, it.title, `s${i + 1}`), ...(format === "pdf" ? drawSymbols(local).flatMap(shrinkWideTable) : local)];
    };

    async function uploadedFile(it) {
      const file = resolveUpload(it.local_path);
      if (!file) throw new Error("The uploaded file is missing from the server. Please upload it again.");
      return file;
    }

    async function pdfItem(it, i) {
      const file = await uploadedFile(it);
      if (format === "pdf") {
        const name = `appended-${i + 1}.pdf`;
        await preparePdfPages(file, path.join(workdir, name));
        // Pages shrink a little to leave room for the book's page number underneath
        const opts = ["pages=-", "scale=0.88", "offset=0 0.3in", `pagecommand={\\thispagestyle{${showPageNumbers ? "plain" : "empty"}}}`,
          `addtotoc={1,section,1,{${escapeLatex(smarten(it.title))}},s${i + 1}}`];
        return [rawLatex(`\\includepdf[${opts.join(",")}]{${name}}`)];
      }
      if (!(await countPdfPages(file))) throw new Error(UNREADABLE_PDF);
      const paragraphs = await extractPdfParagraphs(file).catch(() => null);
      const top = header(1, it.title, `s${i + 1}`);
      if (paragraphs) {
        const start = sameAsTitle(paragraphs[0], it.title) ? 1 : 0;
        return [top, ...paragraphs.slice(start).map(p => (p.heading ? para(strong(p.text)) : para(textInlines(p.text))))];
      }
      const scans = format === "epub" ? await renderPdfPages(file, workdir, `scan-${i + 1}`) : [];
      if (!scans.length) throw new Error("No text could be read from this PDF. It may be a scan.");
      return [top, ...scans.flatMap((s, n) => figure(image(s, `${it.title}, page ${n + 1} (scanned page)`), [], figures))];
    }
    const sameAsTitle = (p, title) => p?.heading && p.text.trim().toLowerCase() === String(title).trim().toLowerCase();

    async function docxItem(it, i) {
      const media = path.join(workdir, `docx-${i + 1}`);
      const { out } = await run("pandoc", ["-f", "docx", "-t", "json", `--extract-media=${media}`, await uploadedFile(it)]);
      return content(it, i, parseBlocks(out));
    }

    async function webItem(it, i) {
      const accessed = (it.created_at || new Date().toISOString()).slice(0, 10);
      let html;
      if (it.type === "url" && it.cached_content) {
        if (LEGACY_BOT_MARKER.test(it.cached_content)) throw new Error(BOT_PROTECTION_MESSAGE);
        html = await savedPageToHtml(it.cached_content);
        if (isWikipedia(it.source_url)) wikipediaCredits[i] = { title: it.title, url: it.source_url, accessed };
      } else {
        const page = await fetchPage(it.source_url);
        html = page.html;
        warnings.push(...page.warnings);
        if (page.wikipedia) wikipediaCredits[i] = { ...page.wikipedia, accessed: today() };
      }
      const blocks = await content(it, i, await htmlToBlocks(html));
      if (!wikipediaCredits[i]) sourceCredits[i] = { title: it.title, url: it.source_url, kind: "web", accessed };
      return blocks;
    }

    async function imageItem(it, i) {
      const { caption = "", widthPct } = it.options || {};
      const alt = String(caption).trim() || it.title || "Image";
      const data = it.local_path
        ? await fs.promises.readFile(await uploadedFile(it))
        : (await fetcher.politeFetch(it.source_url, { accept: IMAGE_ACCEPT, maxBytes: 25 * 1024 * 1024 })).body;
      if (it.source_url) sourceCredits[i] = { title: it.title, url: it.source_url, kind: "image", accessed: (it.created_at || today()).slice(0, 10) };
      const top = it.title ? [header(1, it.title, `s${i + 1}`)] : [];
      const showCaption = String(caption).trim() && String(caption).trim() !== it.title;
      if (format === "markdown") {
        return [...top, it.source_url ? para(image(it.source_url, alt)) : para(emph(`[Image: ${alt}]`)), ...(showCaption ? [para(textInlines(caption))] : [])];
      }
      const file = await saveEmbeddableImage(data, workdir);
      if (!file) throw new Error("This file isn't a picture the exporter can read.");
      const width = Math.min(100, Math.max(10, Number(widthPct) || 80));
      return [...top, ...figure(image(file, alt, [["width", `${width}%`]]), showCaption ? [{ t: "Plain", c: textInlines(caption) }] : [], figures)];
    }

    const builders = { pdf: pdfItem, docx: docxItem, url: webItem, wikipedia: webItem, image: imageItem,
      heading: async (it, i) => [header(1, it.title, `s${i + 1}`)] };

    function personName(username) {
      const p = getPerson(username) || {};
      return { name: `${p.first_name || ""} ${p.last_name || ""}`.trim() || username || "Unknown", affiliation: (p.affiliation || "").trim() };
    }

    function creditsBlocks() {
      const wiki = wikipediaCredits.filter(Boolean), sources = sourceCredits.filter(Boolean);
      if (!wiki.length && !sources.length) return [];
      const by = personName(project.author_username);
      const blocks = [header(1, "Credits", "credits"),
        para(strong(`Reader collection assembled by ${by.name}`), textInlines(by.affiliation ? ` of ${by.affiliation}` : "").flatMap((n, k) => (k ? [n] : [{ t: "Space" }, n])), str("."))];
      if (project.is_copy) {
        const original = personName(project.original_author_username || project.author_username);
        blocks.push(para(textInlines(`Based on a previous version originally assembled by ${original.name}${original.affiliation ? ` of ${original.affiliation}` : ""}.`)));
      }
      const entry = (c, note) => [{ t: "Plain", c: [...textInlines(`${c.title || "(Untitled)"} — `), { t: "Space" }, link(c.url), { t: "Space" }, ...textInlines(`${note}(accessed ${c.accessed})`)] }];
      if (wiki.length) {
        blocks.push(header(2, "Attributions", "attributions"),
          para(textInlines("This document includes content from Wikipedia, available under the Creative Commons Attribution-ShareAlike License (CC BY-SA).")),
          { t: "BulletList", c: wiki.map(c => entry(c, c.revision ? `(rev ${c.revision}) ` : "")) });
      }
      if (sources.length) blocks.push(header(2, "Sources", "sources"), { t: "BulletList", c: sources.map(c => entry(c, `(${c.kind}) `)) });
      return blocks;
    }

    try {
      onProgress({ step: 0, total: totalSteps, message: "Collecting items" });
      const titlePage = items.find(it => it.type === "titlepage");

      // Prepare items side by side; the fetcher still sends one request at a time to each site
      const built = await mapLimit(items, 4, async (it, i) => {
        if (it.type === "titlepage" || !builders[it.type]) { step++; return null; }
        try {
          const blocks = await builders[it.type](it, i);
          report(`Added: ${it.title}`);
          return blocks;
        } catch (err) {
          console.warn(`⚠ Skipped "${it.title}": ${err.message}`);
          failed.push({ title: it.title, url: it.source_url || null, error: err.message.split("\n")[0] });
          report(`Skipped: ${it.title}`);
          return null;
        }
      });

      const sections = built.map((blocks, i) => ({ blocks, isHeading: items[i].type === "heading" })).filter(s => s.blocks);
      const credits = creditsBlocks();
      if (credits.length) sections.push({ blocks: credits, isHeading: false });

      const blocks = [];
      let afterHeading = false;
      for (const s of sections) {
        // Each item starts a page, except that content follows straight on from a Heading item
        if (format === "pdf" && !afterHeading) blocks.push(rawLatex("\\clearpage"));
        blocks.push(...s.blocks);
        afterHeading = s.isHeading;
      }

      const title = smarten(titlePage?.title || project.name || "Untitled").trim();
      const subtitle = smarten(titlePage?.options?.subtitle).trim();
      const author = personName(project.author_username).name;
      const meta = { lang: { t: "MetaString", c: "en" } };
      if (format === "epub") {
        meta.title = { t: "MetaInlines", c: textInlines(title) };
        if (subtitle) meta.subtitle = { t: "MetaInlines", c: textInlines(subtitle) };
        meta.author = { t: "MetaList", c: [{ t: "MetaInlines", c: textInlines(author) }] };
        meta.date = { t: "MetaString", c: today() };
      }
      if (format === "markdown" && titlePage) {
        blocks.unshift(header(1, title), ...(subtitle ? [header(2, subtitle)] : []), { t: "HorizontalRule" });
      }

      onProgress({ step: totalSteps - 1, total: totalSteps, message: `Building the ${format === "pdf" ? "PDF" : format === "epub" ? "EPUB" : "Markdown file"}` });
      const write = async (name, text) => { await fs.promises.writeFile(path.join(workdir, name), text); return name; };
      const book = await write("book.json", JSON.stringify({ "pandoc-api-version": pandoc.api, meta, blocks }));
      const outPath = path.join(exportsDir, `${nanoid(21)}.${EXTENSIONS[format]}`);
      const args = ["-f", "json", book, "-o", outPath];
      const tocArgs = includeToc ? ["--toc", "--toc-depth=3"] : [];

      if (format === "markdown") {
        await run("pandoc", [...args, "-t", "gfm", "--wrap=none"], { cwd: workdir });
      } else if (format === "epub") {
        args.push("-t", "epub3", "--css", await write("book.css", EPUB_CSS), ...tocArgs, "--toc-depth=3");
        if (pandoc.major >= 3) args.push(`--epub-title-page=${titlePage ? "true" : "false"}`);
        await run("pandoc", args, { cwd: workdir, timeoutMs: 300_000 });
      } else {
        const numbering = showPageNumbers ? "" : "\\pagenumbering{gobble}\n";
        args.push(...tocArgs, "-V", "geometry:margin=1in", "-V", `title-meta=${escapeLatex(title)}`, "-V", `author-meta=${escapeLatex(author)}`,
          "--include-in-header", await write("header.tex", LATEX_HEADER + numbering));
        if (titlePage) {
          args.push("--include-before-body", await write("titlepage.tex", [
            "\\hypersetup{pageanchor=false}", "\\begin{titlepage}", "\\vspace*{0.35\\textheight}", "\\begin{center}",
            `{\\Huge\\bfseries ${escapeLatex(title)}\\par}`, subtitle ? `\\vspace{1.5cm}{\\Large ${escapeLatex(subtitle)}\\par}` : "",
            "\\end{center}", "\\end{titlepage}", "\\hypersetup{pageanchor=true}"
          ].join("\n")));
        }
        let lastError;
        for (const engine of engines) {
          try {
            const { err } = await run("pandoc", [...args, "--pdf-engine", findTool(engine)], { cwd: workdir, timeoutMs: 600_000 });
            const missing = new Set([...err.matchAll(/Missing character: There is no .*?\(U\+([0-9A-F]+)\)/g)].map(m => String.fromCodePoint(parseInt(m[1], 16))));
            if (missing.size) warnings.push(`The PDF font has no shape for: ${[...missing].slice(0, 20).join(" ")}. These characters are blank in the PDF; the EPUB shows them.`);
            lastError = null;
            break;
          } catch (err) { lastError = err; }
        }
        if (lastError) throw lastError;
      }

      return {
        path: outPath,
        filename: cleanFileName(project.name, EXTENSIONS[format]),
        failedPages: failed.length ? failed : null,
        warnings: warnings.length ? [...new Set(warnings)] : null
      };
    } finally {
      await fs.promises.rm(workdir, { recursive: true, force: true }).catch(err => console.warn("Failed to clean up", workdir, err.message));
    }
  }

  return { exportProject, cacheUrlContent };
}
