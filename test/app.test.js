// End-to-end checks against a real server with a throwaway database.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { strToU8, strFromU8, unzipSync, zipSync } from "fflate";
import { findTool, run } from "../lib/tools.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASSWORD = "correct-horse-battery-staple";
const pngChunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]), size = Buffer.alloc(4), crc = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  crc.writeUInt32BE(zlib.crc32(body));
  return Buffer.concat([size, body, crc]);
};
const PNG = Buffer.concat([ // 10x10, 8-bit gray
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  pngChunk("IHDR", Buffer.from([0, 0, 0, 10, 0, 0, 0, 10, 8, 0, 0, 0, 0])),
  pngChunk("IDAT", zlib.deflateSync(Buffer.alloc(110))),
  pngChunk("IEND", Buffer.alloc(0))
]);
const CUT_OFF_PNG = PNG.subarray(0, 45);
const hasPandoc = !!findTool("pandoc");
const hasPdf = hasPandoc && ["tectonic", "xelatex"].some(findTool) && !!findTool("pdftotext");
let dataDir, base, server, samplePdf, log = "";

// A minimal signed-in client
function client() {
  let cookie = "";
  return async (method, url, body, { raw = false } = {}) => {
    const isForm = body instanceof FormData;
    const res = await fetch(base + url, {
      method, headers: { cookie, ...(body && !isForm ? { "Content-Type": "application/json" } : {}) },
      body: isForm ? body : body ? JSON.stringify(body) : undefined
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    if (raw) return res;
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}
const admin = client(), author = client(), other = client(), visitor = client();

async function exportAs(who, id, format, options = {}) {
  const { status, body } = await who("POST", `/api/projects/${id}/export`, { format, ...options });
  assert.equal(status, 200, JSON.stringify(body));
  const stream = await who("GET", `/api/progress/${body.jobId}`, null, { raw: true });
  let text = "", state;
  for await (const chunk of stream.body) {
    text += Buffer.from(chunk).toString();
    state = JSON.parse(text.trim().split("\n\n").at(-1).replace(/^data: /, "") || "{}");
    if (state.done) break;
  }
  assert.equal(state.error, undefined, state.error);
  const res = await who("GET", state.downloadUrl, null, { raw: true });
  return { state, disposition: res.headers.get("content-disposition"), data: Buffer.from(await res.arrayBuffer()) };
}

function uploadForm(name, type, data, title) {
  const fd = new FormData();
  fd.append("file", new Blob([data], { type }), name);
  if (title) fd.append("title", title);
  return fd;
}
function importForm(zip, fields = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ copyrightAck: "true", ...fields })) fd.append(k, v);
  fd.append("file", new Blob([zip], { type: "application/zip" }), "project.zip");
  return fd;
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "myot-test-"));
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
  base = `http://localhost:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), PUBLIC_BASE_URL: base, MYOT_DATA_DIR: dataDir, MAILGUN_API_KEY: "", NODE_ENV: "test",
      BOOTSTRAP_ADMIN_USERNAME: "boss", BOOTSTRAP_ADMIN_PASSWORD: PASSWORD }
  });
  server.stdout.on("data", d => { log += d; });
  server.stderr.on("data", d => { log += d; });
  for (let i = 0; ; i++) {
    if (await fetch(`${base}/api/me`).then(() => true, () => false)) break;
    if (i > 100) throw new Error(`Server did not start:\n${log}`);
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal((await admin("POST", "/api/auth/login", { username: "boss", password: PASSWORD })).status, 200);
  for (const [who, username] of [[author, "author"], [other, "other"]]) {
    await admin("POST", "/api/admin/users", { username, password: PASSWORD, first_name: username, last_name: "Tester", affiliation: "Test University" });
    assert.equal((await who("POST", "/api/auth/login", { username, password: PASSWORD })).status, 200);
  }
  if (hasPdf) {
    const file = path.join(dataDir, "sample.pdf");
    const engine = findTool("tectonic") || findTool("xelatex");
    await run("pandoc", ["-o", file, "--pdf-engine", engine], { input: "\\pagestyle{empty}\n\nAppended page one text, long enough to count as real writing.\n\n\\newpage\n\nAppended page two text, long enough to count as real writing.", timeoutMs: 300_000 });
    samplePdf = fs.readFileSync(file);
  }
});

after(() => {
  server?.kill();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const newProject = async (who, name) => (await who("POST", "/api/projects", { name, copyrightAck: true })).body.id;

test("creating or copying a project requires the copyright confirmation, which is recorded", async () => {
  const refused = await author("POST", "/api/projects", { name: "No ack" });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /copyright/i);
  const id = await newProject(author, "With ack");
  const { body } = await author("GET", `/api/projects/${id}`);
  assert.equal(body.copyright_ack_by, "author");
  assert.ok(Date.parse(body.copyright_ack_at));
  assert.equal((await visitor("GET", `/api/projects/${id}`)).body.copyright_ack_by, undefined);
  assert.equal((await other("POST", `/api/projects/${id}/copy`, {})).status, 400);
  const copy = await other("POST", `/api/projects/${id}/copy`, { copyrightAck: true });
  assert.equal(copy.body.version_text, "v1.1");
  assert.equal((await other("GET", `/api/projects/${copy.body.id}`)).body.copyright_ack_by, "other");
});

test("existing features still work: items, reorder, edit, comments, versions, permissions, delete", async () => {
  const id = await newProject(author, "Regression");
  const add = (title, extra) => author("POST", `/api/projects/${id}/items`, { type: "heading", title, ...extra });
  const a = (await add("One")).body.id, b = (await add("Two")).body.id;
  assert.equal((await author("PUT", `/api/projects/${id}/items/reorder`, { order: [{ id: b, position: 1 }, { id: a, position: 2 }] })).status, 200);
  assert.equal((await author("PATCH", `/api/projects/${id}/items/${a}`, { title: "Uno" })).status, 200);
  assert.deepEqual((await author("GET", `/api/projects/${id}`)).body.items.map(i => i.title), ["Two", "Uno"]);
  assert.equal((await other("PATCH", `/api/projects/${id}/items/${a}`, { title: "x" })).status, 403);
  assert.equal((await visitor("POST", "/api/projects", { name: "x", copyrightAck: true })).status, 401);
  assert.equal((await add("x", { type: "url", url: "http://127.0.0.1/secret" })).status, 400);
  assert.equal((await author("PUT", `/api/projects/${id}`, { name: "Regression 2" })).body.version, "v2");
  const comment = await other("POST", `/api/projects/${id}/comments`, { comment_text: "Nice" });
  assert.equal(comment.status, 200);
  assert.equal((await author("DELETE", `/api/comments/${comment.body.id}`)).status, 403);
  assert.deepEqual((await author("GET", `/api/projects/${id}/version-log`)).body.map(v => v.action), ["save", "create"]);
  assert.equal((await author("DELETE", `/api/projects/${id}/items/${b}`)).status, 200);
  assert.equal((await other("DELETE", `/api/projects/${id}`)).status, 403);
  assert.equal((await author("DELETE", `/api/projects/${id}`)).status, 200);
  assert.equal((await author("GET", `/api/projects/${id}`)).status, 404);
});

test("only admins can export or import project files", async () => {
  const id = await newProject(author, "Private tools");
  assert.equal((await author("GET", `/api/projects/${id}/bundle`)).status, 403);
  assert.equal((await visitor("GET", `/api/projects/${id}/bundle`)).status, 401);
  assert.equal((await author("POST", "/api/projects/import", importForm(Buffer.from("x")))).status, 403);
});

test("a project survives export and import, into a new or an existing project", async () => {
  const id = await newProject(author, "Reader: Fall/2026");
  await author("PUT", `/api/projects/${id}`, { name: "Reader: Fall/2026", options: { includeToc: false, showPageNumbers: true, keywords: ["civics"] } });
  await author("POST", `/api/projects/${id}/items`, { type: "titlepage", title: "Reader", options: { subtitle: "Sub" } });
  await author("POST", `/api/projects/${id}/items`, { type: "heading", title: "Chapter <1>" });
  await author("POST", `/api/projects/${id}/items`, { type: "wikipedia", title: "Bacon", url: "https://en.wikipedia.org/wiki/Bacon%27s_Rebellion" });
  assert.equal((await author("POST", `/api/projects/${id}/items/upload`, uploadForm("a.png", "image/png", PNG, "Picture"))).status, 200);

  const res = await admin("GET", `/api/projects/${id}/bundle`, null, { raw: true });
  assert.match(res.headers.get("content-disposition"), /Reader Fall 2026\.zip/);
  const zip = new Uint8Array(await res.arrayBuffer());
  const manifest = strFromU8(unzipSync(zip)["project.json"]);
  assert.doesNotMatch(manifest, /author|@/, "no account details in the file");

  const refused = await admin("POST", "/api/projects/import", importForm(zip, { copyrightAck: "false" }));
  assert.equal(refused.status, 400);
  const fresh = await admin("POST", "/api/projects/import", importForm(zip));
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  const copy = (await admin("GET", `/api/projects/${fresh.body.id}`)).body;
  assert.equal(copy.name, "Reader: Fall/2026");
  assert.equal(copy.author_username, "boss");
  assert.deepEqual(copy.options, { includeToc: false, showPageNumbers: true, keywords: ["civics"] });
  assert.deepEqual(copy.items.map(i => [i.type, i.title]), [["titlepage", "Reader"], ["heading", "Chapter <1>"], ["wikipedia", "Bacon"], ["image", "Picture"]]);
  assert.equal(copy.items[0].options.subtitle, "Sub");
  assert.deepEqual(fs.readFileSync(path.join(dataDir, "uploads", copy.items[3].local_path)), PNG);

  const into = await admin("POST", "/api/projects/import", importForm(zip, { projectId: id }));
  assert.equal(into.body.added, 3, "the project keeps its own title page");
  const merged = (await admin("GET", `/api/projects/${id}`)).body;
  assert.equal(merged.items.length, 7);
  assert.equal(merged.author_username, "author");
});

test("hostile or broken project files are refused and leave nothing behind", async () => {
  const uploads = () => fs.readdirSync(path.join(dataDir, "uploads")).length;
  const before = uploads();
  const bundle = (items, files = {}) => zipSync({ "project.json": strToU8(JSON.stringify({ format: "myotextbook-project", version: 1, project: { name: "x" }, items })), ...files });
  const cases = [
    [Buffer.from("not a zip"), /readable project file/],
    [zipSync({ "other.txt": strToU8("x") }), /isn't a MYOTextbook/],
    [bundle([{ type: "script", title: "x" }]), /unknown type/],
    [bundle([{ type: "url", title: "x", source_url: "http://169.254.169.254/" }]), /private network/],
    [bundle([{ type: "url", title: "x", source_url: "file:///etc/passwd" }]), /http/],
    [bundle([{ type: "pdf", title: "x", file: "../../db.sqlite" }]), /isn't in the project file/],
    [bundle([{ type: "pdf", title: "x", file: "files/1.pdf" }], { "files/1.pdf": strToU8("<html>") }), /valid PDF/]
  ];
  for (const [zip, expected] of cases) {
    const r = await admin("POST", "/api/projects/import", importForm(zip));
    assert.equal(r.status, 400);
    assert.match(r.body.error, expected);
  }
  assert.equal(uploads(), before);
});

test("PDF: one contents page, appended PDF listed and numbered, clean file name", { skip: !hasPdf && "needs pandoc, a TeX engine, and poppler" }, async () => {
  const id = await newProject(author, "1483 reader test");
  await author("POST", `/api/projects/${id}/items`, { type: "titlepage", title: "50% & more_stuff \\input{x}", options: { subtitle: "Readings" } });
  await author("POST", `/api/projects/${id}/items`, { type: "heading", title: "Chapter $1 {a} \\LaTeX" });
  await author("POST", `/api/projects/${id}/items/upload`, uploadForm("a.png", "image/png", PNG, "Picture"));
  await author("POST", `/api/projects/${id}/items/upload`, uploadForm("b.pdf", "application/pdf", samplePdf, "Appended, 100% & PDF"));
  await author("POST", `/api/projects/${id}/items`, { type: "heading", title: "Last part" });
  await author("POST", `/api/projects/${id}/items/upload`, uploadForm("broken.pdf", "application/pdf", "%PDF-1.4 broken", "Broken file"));
  await author("POST", `/api/projects/${id}/items/upload`, uploadForm("cut.png", "image/png", CUT_OFF_PNG, "Cut-off picture"));

  const out = await exportAs(author, id, "pdf");
  assert.match(out.disposition, /filename="1483 reader test\.pdf"/);
  assert.equal(out.state.filename, "1483 reader test.pdf");
  assert.deepEqual(out.state.failedPages.map(f => f.title).sort(), ["Broken file", "Cut-off picture"]);
  const file = path.join(dataDir, "out.pdf");
  fs.writeFileSync(file, out.data);
  const pages = (await run("pdftotext", ["-layout", file, "-"])).out.split("\f");
  assert.match(pages[0], /50% & more_stuff \\input\{x\}/);
  assert.match(pages[1], /Chapter \$1 \{a\} \\LaTeX\s+2/);
  assert.match(pages[1], /Appended, 100% & PDF\s+3/);
  assert.match(pages[1], /Last part\s+5/);
  assert.match(pages[3], /Appended page one text,[\s\S]*\b3\s*$/);
  assert.match(pages[4], /Appended page two text,[\s\S]*\b4\s*$/);
  assert.equal(pages.filter(t => /^\s*Contents/.test(t)).length, 1);

  const plain = await exportAs(author, id, "pdf", { includeToc: false, showPageNumbers: false });
  fs.writeFileSync(file, plain.data);
  const text = (await run("pdftotext", ["-layout", file, "-"])).out;
  assert.doesNotMatch(text, /Contents/);
  assert.doesNotMatch(text.split("\f")[2], /^\s*\d+\s*$/m);
});

test("EPUB and Markdown include each item once, with the PDF's text", { skip: !hasPdf && "needs pandoc, a TeX engine, and poppler" }, async () => {
  const id = await newProject(author, "Ebook");
  await author("POST", `/api/projects/${id}/items`, { type: "heading", title: "Part A" });
  await author("POST", `/api/projects/${id}/items/upload`, uploadForm("b.pdf", "application/pdf", samplePdf, "Appended"));
  await author("POST", `/api/projects/${id}/items/upload`, uploadForm("a.png", "image/png", PNG, "Picture"));
  const epub = await exportAs(author, id, "epub");
  assert.match(epub.disposition, /filename="?Ebook\.epub"?$/);
  const entries = unzipSync(new Uint8Array(epub.data));
  const nav = strFromU8(entries["EPUB/nav.xhtml"]);
  for (const t of ["Part A", "Appended", "Picture"]) assert.equal(nav.split(`>${t}</a>`).length - 1 >= 1, true, t);
  const body = Object.entries(entries).filter(([n]) => n.endsWith(".xhtml")).map(([, v]) => strFromU8(v)).join("");
  assert.match(body, /Appended page one text,/);
  assert.ok(Object.keys(entries).some(n => /media\/.+\.png$/.test(n)));
  const md = (await exportAs(author, id, "markdown")).data.toString();
  assert.match(md, /^# Part A[\s\S]*# Appended[\s\S]*Appended page two text,/);
  assert.doesNotMatch(md, /clearpage|<div/);
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "tmp")), [], "workspaces are cleaned up");
});
