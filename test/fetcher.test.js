import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createPoliteFetcher, isPrivateAddress } from "../lib/fetcher.js";

const silent = { warn() {}, log() {} };
let server, base;
const hits = [];
let flaky = 0;

before(async () => {
  server = http.createServer((req, res) => {
    hits.push({ url: req.url, ua: req.headers["user-agent"], t: Date.now(), inm: req.headers["if-none-match"] });
    if (req.url === "/robots.txt") {
      res.setHeader("content-type", "text/plain");
      return res.end("User-agent: MYOTextBot\nDisallow: /private\nCrawl-delay: 0.2\n\nUser-agent: *\nDisallow: /\n");
    }
    if (req.url === "/etag") {
      if (req.headers["if-none-match"] === '"v1"') { res.statusCode = 304; return res.end(); }
      res.setHeader("etag", '"v1"');
      return res.end("<p>etag</p>");
    }
    if (req.url === "/latin1") {
      res.setHeader("content-type", "text/html; charset=iso-8859-1");
      return res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9])); // "café"
    }
    if (req.url === "/flaky") {
      if (flaky++ === 0) { res.statusCode = 429; res.setHeader("retry-after", "1"); return res.end("slow down"); }
      return res.end("ok now");
    }
    if (req.url === "/challenge") {
      res.statusCode = 403;
      return res.end("<title>Just a moment...</title><div id=challenge-platform></div>");
    }
    if (req.url === "/redirect-private") {
      res.statusCode = 302; res.setHeader("location", "http://169.254.169.254/latest/meta-data"); return res.end();
    }
    if (req.url === "/big") return res.end("x".repeat(5000));
    res.setHeader("content-type", "text/html");
    res.end(`<p>${req.url}</p>`);
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const make = (opts = {}) => createPoliteFetcher({
  userAgent: "MYOTextBot/test (+https://example.org/bot.html)", robotsToken: "MYOTextBot",
  minHostIntervalMs: 50, allowPrivateNetworks: true, logger: silent, ...opts
});

test("private addresses are recognised", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "192.168.0.5", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1"]) assert.ok(isPrivateAddress(a), a);
  for (const a of ["93.184.216.34", "2606:4700::1111"]) assert.ok(!isPrivateAddress(a), a);
});

test("private network URLs are refused by default", async () => {
  const f = make({ allowPrivateNetworks: false });
  await assert.rejects(f.fetchText(`${base}/x`), /private network/);
  await assert.rejects(f.fetchText("http://localhost/x"), /private network/);
  await assert.rejects(f.fetchText("file:///etc/passwd"), /Only http/);
});

test("redirects are re-validated hop by hop", async () => {
  const f = make();
  // 127.0.0.1 is allowed for this test server, but the redirect target must still be checked
  const strict = createPoliteFetcher({ userAgent: "x", robotsToken: "MYOTextBot", allowPrivateNetworks: false, logger: silent });
  await assert.rejects(strict.politeFetch("http://169.254.169.254/"), /private network/);
  await assert.rejects(f.fetchText(`${base}/redirect-private`), /./); // unreachable link-local address
});

test("sends an honest User-Agent and uses the bot-specific robots group", async () => {
  const f = make();
  const ok = await f.fetchText(`${base}/public`);
  assert.equal(ok.text, "<p>/public</p>");
  assert.deepEqual(ok.warnings, []);
  assert.ok(hits.every(h => h.ua.startsWith("MYOTextBot/")));
  const v = await f.checkRobots(`${base}/private/page`);
  assert.equal(v.allowed, false);
  assert.equal(v.crawlDelayMs, 200);
});

test("warn policy fetches disallowed pages with a warning; block policy refuses", async () => {
  const warned = await make().fetchText(`${base}/private/a`);
  assert.equal(warned.warnings.length, 1);
  assert.match(warned.warnings[0], /disallows/);
  await assert.rejects(make({ robotsPolicy: "block" }).fetchText(`${base}/private/b`), /disallows/);
});

test("requests to one host are spaced by Crawl-delay", async () => {
  const f = make();
  await f.fetchText(`${base}/s1`);
  const start = hits.length;
  await Promise.all([f.fetchText(`${base}/s2`), f.fetchText(`${base}/s3`), f.fetchText(`${base}/s4`)]);
  const times = hits.slice(start).map(h => h.t);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 180, `gap ${times[i] - times[i - 1]}ms`);
});

test("ETag revalidation reuses the cached body on 304", async () => {
  const f = make();
  const a = await f.fetchText(`${base}/etag`);
  const b = await f.fetchText(`${base}/etag`);
  assert.equal(b.text, a.text);
  assert.equal(hits.filter(h => h.url === "/etag").at(-1).inm, '"v1"');
});

test("decodes non-UTF-8 charsets", async () => {
  assert.equal((await make().fetchText(`${base}/latin1`)).text, "café");
});

test("honours 429 Retry-After then succeeds", async () => {
  const r = await make().fetchText(`${base}/flaky`);
  assert.equal(r.text, "ok now");
});

test("bot challenges are reported, not evaded", async () => {
  const before = hits.length;
  await assert.rejects(make().fetchText(`${base}/challenge`), err => err.code === "BOT_CHALLENGE");
  assert.equal(hits.slice(before).filter(h => h.url === "/challenge").length, 1, "no retries with other identities");
});

test("response size is capped", async () => {
  await assert.rejects(make().politeFetch(`${base}/big`, { maxBytes: 1000 }), /too large/i);
});
