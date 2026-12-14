// ---- turning web pages into clean article HTML ----
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function normalizeUrlMaybe(u) {
  if (!u) return u;
  try { new URL(u); return u; } catch {}
  if (/^[\w.-]+\.[a-z]{2,}([/:].*)?$/i.test(u)) return `https://${u}`;
  return `https://${u}`;
}

export function isWikipedia(url) {
  try {
    const u = new URL(url);
    return /(^|\.)wikipedia\.org$/i.test(u.hostname) && /^\/wiki\//.test(u.pathname);
  } catch { return false; }
}

export function wikipediaTitleFromUrl(url) {
  const u = new URL(url);
  const title = decodeURIComponent(u.pathname.replace(/^\/wiki\//, ""));
  const oldid = u.searchParams.get("oldid") || null;
  return { title, lang: u.hostname.split(".")[0] || "en", oldid };
}

// Detect a publisher's request not to store copies (X-Robots-Tag / <meta name="robots">)
export function robotsMetaDirectives(html, headers) {
  const header = (headers?.get?.("x-robots-tag") || "").toLowerCase();
  const metas = [...html.slice(0, 200_000).matchAll(/<meta\b[^>]*name=["']?(?:robots|myotextbot)["']?[^>]*>/gi)]
    .map(m => (/content=["']([^"']*)["']/i.exec(m[0])?.[1] || "").toLowerCase());
  const all = [header, ...metas].join(",");
  return { noarchive: /noarchive|noindex|none/.test(all) };
}

// Turn lazy-loaded images into real ones and make every link/image URL absolute,
// so content keeps working once it's out of the original page.
function normalizeDocumentUrls(doc, baseUrl) {
  const abs = u => { try { return new URL(u, baseUrl).href; } catch { return null; } };
  doc.querySelectorAll("noscript").forEach(ns => {
    // Many lazy-loaders put the real <img> inside <noscript>; unwrap it and drop the placeholder
    const inner = ns.querySelector("img") ? ns.innerHTML : (/<img\b/i.test(ns.textContent) ? ns.textContent : null);
    if (inner == null) { ns.remove(); return; }
    const prev = ns.previousElementSibling;
    if (prev?.tagName === "IMG" && (prev.dataset.src || prev.dataset.lazySrc || /lazy/i.test(prev.className))) prev.remove();
    ns.outerHTML = inner;
  });
  doc.querySelectorAll("img").forEach(img => {
    const lazy = img.getAttribute("data-src") || img.getAttribute("data-lazy-src") || img.getAttribute("data-original") || img.getAttribute("data-url");
    const srcset = img.getAttribute("srcset") || img.getAttribute("data-srcset");
    let src = img.getAttribute("src");
    if (lazy && (!src || src.startsWith("data:") || /blank|placeholder|spacer|lazy/i.test(src))) src = lazy;
    if (srcset) {
      // Take the sharpest candidate; 96-dpi thumbnails look poor in print. The width attribute
      // (when there is one) still decides how large the picture appears.
      const best = srcset.split(/,\s+/).map(c => c.trim().split(/\s+/)).sort((a, b) => parseFloat(b[1] || 1) - parseFloat(a[1] || 1))[0];
      if (best?.[0] && !best[0].startsWith("data:")) src = best[0];
    }
    if (!src) { img.remove(); return; }
    if (!src.startsWith("data:")) {
      const resolved = abs(src);
      if (!resolved) { img.remove(); return; }
      src = resolved;
    }
    img.setAttribute("src", src);
    for (const a of ["srcset", "sizes", "data-src", "data-srcset", "data-lazy-src", "data-original", "data-url", "loading"]) img.removeAttribute(a);
  });
  doc.querySelectorAll("a[href]").forEach(a => {
    const href = a.getAttribute("href");
    if (href.startsWith("#") || /^(mailto|tel):/i.test(href)) return;
    const resolved = abs(href);
    if (resolved && /^https?:/i.test(resolved)) a.setAttribute("href", resolved);
    else a.removeAttribute("href");
  });
}

// "Share this page" links and their icons, which are never part of the reading
const SHARE_LINK_RE = /classroom\.google\.com\/share|facebook\.com\/(?:sharer|share|dialog)|(?:twitter|x)\.com\/(?:intent|share)|linkedin\.com\/(?:share|cws|sharing)|pinterest\.[a-z.]+\/pin\/create|reddit\.com\/submit|(?:api\.whatsapp\.com|wa\.me|t\.me\/share|threads\.net\/intent|bsky\.app\/intent)|tumblr\.com\/(?:share|widgets\/share)|getpocket\.com\/(?:save|edit)/i;

function removeShareLinks(doc) {
  for (const a of doc.querySelectorAll("a[href]")) {
    if (!SHARE_LINK_RE.test(a.getAttribute("href"))) continue;
    let node = a;
    // Take wrappers that held nothing else with it
    while (node.parentElement && node.parentElement !== doc.body && node.parentElement.textContent.trim() === node.textContent.trim()) {
      node = node.parentElement;
    }
    node.remove();
  }
}

export function cleanWikipediaHtml(html, baseUrl) {
  html = html.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFDD0-\uFDEF\uFFF0-\uFFFF]/g, "");
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  normalizeDocumentUrls(doc, baseUrl);
  const selectors = [
    ".hatnote", ".shortdescription", ".ambox", ".mbox-small", ".messagebox",
    "#toc", ".toc",
    ".navbox", ".vertical-navbox", ".sidebar", ".metadata",
    ".sistersitebox", ".sisterproject", ".portal", ".dablink",
    ".mw-editsection", ".mw-empty-elt",
    "sup.reference", ".mw-cite-backlink"
  ];
  selectors.forEach(sel => doc.querySelectorAll(sel).forEach(n => n.remove()));
  doc.querySelectorAll("table").forEach(t => {
    const cls = (t.getAttribute("class") || "").toLowerCase();
    if (/(infobox|navbox|vertical-navbox|sidebar|metadata|ambox|mbox|tmbox|ombox|cmbox|fmbox)/.test(cls)) t.remove();
  });
  doc.querySelectorAll('[role="region"], [role="navigation"], [role="note"]').forEach(n => {
    const cls = (n.getAttribute("class") || "").toLowerCase();
    if (/infobox|navbox|sidebar|metadata/.test(cls)) n.remove();
  });
  doc.querySelectorAll("p").forEach(p => {
    if (!p.textContent.trim() && p.querySelectorAll("img,svg,video,table,ul,ol").length === 0) p.remove();
  });
  return doc.body.innerHTML;
}

// Labels that sites wrap around an article. Anchored, and only applied to short elements, so a
// sentence that merely contains "more from" or "sources" is left alone.
const JUNK_LABEL_RE = new RegExp("^(?:" + [
  "(?:more|latest) from\\b.*", "editor['’]?s['’]? picks?", "trending(?: now)?", "(?:most )?popular(?: now)?",
  "related (?:articles?|stories|posts|content|reading)", "you (?:may|might) also like", "read (?:more|next)\\b.*", "continue reading\\b.*",
  "sign up\\b.*", "subscribe\\b.*", "newsletter(?: sign[- ]?up)?", "share (?:this|on|to|via)\\b.*", "follow us\\b.*",
  "(?:topics|tags|categories|filed under|posted in)\\s*:.*", "advertisement", "©.*", "copyright (?:©|\\(c\\)|\\d{4}|by\\b).*", ".*all rights reserved\\.?"
].join("|") + ")$", "i");
const JUNK_ID_RE = /(?:^|[-_])(?:nav|navigation|menu|breadcrumbs?|share|sharing|social|related|recommended|comments?|newsletter|subscribe|promo|footer)(?:[-_]|$)/i;

// Remove what Readability leaves behind: share bars, link lists, "related articles" labels
function postProcessReadabilityContent(html) {
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  removeShareLinks(doc);
  doc.querySelectorAll("[id]").forEach(el => {
    if (JUNK_ID_RE.test(el.id) && !/^h[1-6]$/i.test(el.tagName)) el.remove();
  });
  doc.querySelectorAll("p, div, section, aside, h2, h3, h4, h5, h6").forEach(el => {
    const text = el.textContent.replace(/\s+/g, " ").trim();
    if (text.length <= 80 && JUNK_LABEL_RE.test(text) && !el.querySelector("img, table, figure")) el.remove();
  });
  // A short list is navigation only when every entry is nothing but a short link
  doc.querySelectorAll("ul, ol").forEach(list => {
    const items = [...list.children].filter(c => c.tagName === "LI");
    const isLinkOnly = li => {
      const text = li.textContent.trim();
      const a = li.querySelector("a[href]");
      return text.length < 50 && a && a.textContent.trim() === text;
    };
    if (items.length && items.length < 10 && items.every(isLinkOnly)) list.remove();
  });
  return doc.body.innerHTML;
}

// Extract the main article content using Readability; fall back to cleaned <main/article/body>
export function extractMainFromHtml(rawHtml, baseUrl = "") {
  const dom = new JSDOM(rawHtml, { url: baseUrl || undefined });
  const doc = dom.window.document;
  // Readability uses metadata from <head>; grab it before cleanup
  const metaTitle = doc.querySelector("meta[property='og:title']")?.getAttribute("content")?.trim();
  normalizeDocumentUrls(doc, baseUrl);
  doc.querySelectorAll("nav,aside,footer,iframe,template,button,dialog").forEach(n => n.remove());
  // Page-level headers only; <header> inside an <article> usually holds the article title
  doc.querySelectorAll("header").forEach(n => { if (!n.closest("article, main")) n.remove(); });

  // Expanded junk selector list for better cleanup
  const junkSel = [
    "[role='navigation']","[role='complementary']","[role='banner']","[role='contentinfo']",
    ".sidebar",".side-bar",".widget",".ad",".ads",".advert",".advertisement",
    ".share",".social",".social-share",".share-buttons",".social-media",
    ".menu",".nav",".navigation",".breadcrumbs",".breadcrumb",
    ".cookie",".gdpr",".newsletter",".subscribe",".subscription",
    ".pagination",".comments",".comment",".related",".recirc",".recommendations",
    ".footer",".header",".hero",".masthead",
    ".promo",".sponsored",".outbrain",".taboola",
    ".attribution",".byline-block",".author-info",
    ".tags",".tag-list",".categories",
    ".more-from",".read-more",".continue-reading",
    ".editor-picks",".editor-choice",".trending",
    ".latest",".popular",".most-read",
    "script","style","link[rel='stylesheet']","meta"
  ].join(",");
  doc.querySelectorAll(junkSel).forEach(n => n.remove());
  
  // Try Readability first (clone to preserve original doc)
  const readerDoc = doc.cloneNode(true);
  const reader = new Readability(readerDoc, {
    charThreshold: 100, // Lower threshold to capture shorter articles
    keepClasses: false
  });
  const art = reader.parse();
  
  if (art && art.content && art.content.trim().length > 100) {
    console.log(`✓ Readability extracted ${art.content.length} chars from ${baseUrl}`);
    // Post-process the Readability output to remove additional artifacts
    const cleanedContent = postProcessReadabilityContent(art.content);
    return { html: cleanedContent, title: art.title || metaTitle || "", byline: art.byline || "" };
  }
  
  console.warn(`⚠ Readability failed for ${baseUrl}, trying fallbacks...`);
  
  // Fallback 1: Try common article selectors
  const articleSelectors = [
    "article",
    "main article",
    "[role='main']",
    "main",
    ".article-content",
    ".post-content",
    ".entry-content",
    ".content-body",
    ".article-body",
    ".story-body",
    "#article-body",
    ".post-body"
  ];
  
  for (const sel of articleSelectors) {
    const elem = doc.querySelector(sel);
    if (elem) {
      // Remove nested junk
      elem.querySelectorAll(junkSel).forEach(n => n.remove());
      const html = elem.innerHTML.trim();
      if (html.length > 100) {
        console.log(`✓ Fallback selector '${sel}' extracted ${html.length} chars`);
        return { html, title: metaTitle || doc.title || "", byline: "" };
      }
    }
  }
  
  // Fallback 2: Get all paragraphs and filter by parent
  const paragraphs = Array.from(doc.querySelectorAll("p"));
  if (paragraphs.length > 2) {
    const contentHtml = paragraphs
      .filter(p => {
        const text = p.textContent.trim();
        return text.length > 50; // Only substantial paragraphs
      })
      .map(p => p.outerHTML)
      .join("\n");
    
    if (contentHtml.length > 100) {
      console.log(`✓ Paragraph extraction found ${contentHtml.length} chars`);
      return { html: contentHtml, title: metaTitle || doc.title || "", byline: "" };
    }
  }
  
  // Last resort: body content
  console.warn(`⚠ All extraction methods failed for ${baseUrl}, using body`);
  const bodyHtml = doc.body?.innerHTML || "";
  return { html: bodyHtml, title: metaTitle || doc.title || "", byline: "" };
}

// Last clean-up before Pandoc reads the HTML. Runs on every export, so it also fixes saved
// (cached) pages that were stored before a cleaning rule existed.
export function prepareHtmlForPandoc(html) {
  // Control characters are invalid in XML and would break the EPUB
  const dom = new JSDOM(html.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFDD0-\uFDEF\uFFFE\uFFFF]/g, ""));
  const doc = dom.window.document;
  doc.querySelectorAll("script, style, template, iframe, object, embed, form, button, input, select, textarea, audio, video, link, meta").forEach(n => n.remove());
  // Text meant only for screen readers or tooltips would be printed as if it were visible
  doc.querySelectorAll("[hidden], .sr-only, .visually-hidden, .screen-reader-text, [style*='display:none'], [style*='display: none']").forEach(n => {
    if (!n.closest("math, .mwe-math-element")) n.remove();
  });
  removeShareLinks(doc);
  doc.querySelectorAll("img").forEach(img => {
    const tiny = ["width", "height"].some(a => /^[01](px)?$/.test(img.getAttribute(a) || ""));
    if (tiny || !img.getAttribute("src")) img.remove(); // tracking pixels
  });
  // Wikipedia ships each formula twice, as MathML and as a fallback picture
  doc.querySelectorAll(".mwe-math-element").forEach(m => {
    if (m.querySelector("math")) m.querySelectorAll("img").forEach(i => i.remove());
  });
  return doc.body.innerHTML;
}
