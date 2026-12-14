// ---- moving a project between MYOTextbook sites as a .zip file ----
//   project.json      name, options, and items (saved web pages included)
//   files/<n>.<ext>   the uploaded PDFs, Word documents, and images the items use
// An imported file is untrusted input: every field is checked and every file is identified by
// its contents, renamed, and size-limited before anything is stored.
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { nanoid } from "nanoid";
import { zip, unzip, strToU8, strFromU8 } from "fflate";
import { sniffImage } from "./images.js";

const zipAsync = promisify(zip), unzipAsync = promisify(unzip);

export const BUNDLE_FORMAT = "myotextbook-project";
export const BUNDLE_VERSION = 1;
const ITEM_TYPES = new Set(["titlepage", "heading", "url", "wikipedia", "image", "pdf", "docx"]);
const FILE_TYPES = new Set(["image", "pdf", "docx"]);
const MAX_ITEMS = 1000;
const MAX_MANIFEST_BYTES = 100 * 1024 * 1024;

export class BundleError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

// Returns { data: Uint8Array, missing: string[] }; `missing` names items whose upload is gone.
export async function createBundle({ project, items, resolveUpload, appVersion }) {
  const entries = {}, missing = [], stored = new Map();
  const outItems = [];
  for (const it of items) {
    const item = { type: it.type, title: it.title, source_url: it.source_url || null, options: it.options || {}, cached_content: it.cached_content || null, added_at: it.created_at };
    if (it.local_path) {
      const file = resolveUpload(it.local_path);
      if (!file) { missing.push(it.title); continue; }
      if (!stored.has(file)) {
        const name = `files/${stored.size + 1}${path.extname(file).toLowerCase() || ".bin"}`;
        entries[name] = [new Uint8Array(await fs.promises.readFile(file)), { level: 0 }]; // already compressed formats
        stored.set(file, name);
      }
      item.file = stored.get(file);
    }
    outItems.push(item);
  }
  const manifest = {
    format: BUNDLE_FORMAT, version: BUNDLE_VERSION, app_version: appVersion, exported_at: new Date().toISOString(),
    project: { name: project.name, options: project.options || {} },
    items: outItems
  };
  entries["project.json"] = strToU8(JSON.stringify(manifest, null, 2));
  return { data: await zipAsync(entries, { level: 6 }), missing };
}

// File extension for an upload of the given item type, judged by content; null if it doesn't match
function identifyUpload(type, bytes) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === "pdf") return buf.subarray(0, 1024).includes("%PDF-") ? "pdf" : null;
  if (type === "docx") return buf.subarray(0, 4).equals(Buffer.from("PK\x03\x04", "latin1")) && buf.includes("word/") ? "docx" : null;
  const kind = sniffImage(buf);
  return kind === "jpeg" ? "jpg" : kind;
}

const text = (v, max) => (typeof v === "string" ? v.replace(/\p{Cc}/gu, " ").trim().slice(0, max) : "");

function cleanItemOptions(type, o) {
  if (!o || typeof o !== "object") return {};
  if (type === "titlepage") return { subtitle: text(o.subtitle, 500) };
  if (type === "image") return { caption: text(o.caption, 2000), widthPct: Math.min(100, Math.max(10, Number(o.widthPct) || 80)) };
  return {};
}

/**
 * Check a bundle and return { name, options, items, files }. Nothing is written to disk.
 * Each item has a `local_path` when it uses a file; `files` maps that new name to its bytes.
 */
export async function readBundle(data, { assertFetchableUrl, maxFileBytes, maxTotalBytes }) {
  let total = 0, entries;
  try {
    entries = await unzipAsync(new Uint8Array(data), {
      filter: f => {
        if (f.name !== "project.json" && !/^files\/\d+\.[a-z0-9]{1,5}$/.test(f.name)) return false;
        const limit = f.name === "project.json" ? MAX_MANIFEST_BYTES : maxFileBytes;
        total += f.originalSize;
        if (f.originalSize > limit || total > maxTotalBytes) throw new BundleError("This project file is too large to import.");
        return true;
      }
    });
  } catch (err) {
    throw err instanceof BundleError ? err : new BundleError("This isn't a readable project file. Choose a .zip made with Export Project.");
  }

  let manifest;
  try { manifest = JSON.parse(strFromU8(entries["project.json"])); } catch { /* handled below */ }
  if (manifest?.format !== BUNDLE_FORMAT || !Array.isArray(manifest.items)) {
    throw new BundleError("This isn't a MYOTextbook project file. Choose a .zip made with Export Project.");
  }
  if (!(manifest.version <= BUNDLE_VERSION)) throw new BundleError("This project file comes from a newer version of MYOTextbook. Update this site first.");
  if (manifest.items.length > MAX_ITEMS) throw new BundleError(`A project file can hold at most ${MAX_ITEMS} items.`);

  const files = new Map(), renamed = new Map();
  const items = manifest.items.map((raw, i) => {
    const where = `Item ${i + 1}`;
    const type = raw?.type;
    if (!ITEM_TYPES.has(type)) throw new BundleError(`${where} has an unknown type.`);
    const item = { type, title: text(raw.title, 500) || (type === "titlepage" ? "" : "Untitled"), source_url: null, local_path: null, options: cleanItemOptions(type, raw.options), cached_content: null };

    if (FILE_TYPES.has(type) && raw.file) {
      const key = `${type}:${raw.file}`;
      if (!renamed.has(key)) {
        const bytes = Object.hasOwn(entries, raw.file) ? entries[raw.file] : null;
        if (!bytes) throw new BundleError(`${where} ("${item.title}") refers to a file that isn't in the project file.`);
        const ext = identifyUpload(type, bytes);
        if (!ext) throw new BundleError(`${where} ("${item.title}") has a file that isn't a valid ${type === "docx" ? "Word document" : type === "pdf" ? "PDF" : "image"}.`);
        const name = `${Date.now()}-${nanoid(10)}.${ext}`;
        renamed.set(key, name);
        files.set(name, bytes);
      }
      item.local_path = renamed.get(key);
    } else if (["url", "wikipedia", "image"].includes(type)) {
      try { item.source_url = assertFetchableUrl(String(raw.source_url || "")).href; } catch (err) { throw new BundleError(`${where} ("${item.title}"): ${err.message}`); }
      if (type === "url" && typeof raw.cached_content === "string") item.cached_content = raw.cached_content;
    } else if (FILE_TYPES.has(type)) {
      throw new BundleError(`${where} ("${item.title}") has no file.`);
    }
    return item;
  });

  const o = manifest.project?.options || {};
  return {
    name: text(manifest.project?.name, 200) || "Imported Project",
    options: {
      includeToc: o.includeToc !== false,
      showPageNumbers: o.showPageNumbers !== false,
      keywords: Array.isArray(o.keywords) ? o.keywords.map(k => text(k, 100)).filter(Boolean).slice(0, 50) : []
    },
    items, files
  };
}
