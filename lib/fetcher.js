// ---- polite outbound fetcher ----
// Every request the server makes to a third-party site goes through here so that we:
//   * identify ourselves honestly (no browser impersonation, no fake referrers)
//   * consult robots.txt (RFC 9309) and honour Crawl-delay
//   * send at most one request at a time per host, spaced out
//   * back off on 429/503 using Retry-After instead of hammering the site
//   * revalidate with ETag / Last-Modified instead of re-downloading
//   * never connect to private/loopback/link-local addresses (SSRF protection)
import dns from "node:dns";
import net from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import robotsParser from "robots-parser";

export class FetchPolicyError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "FetchPolicyError";
    this.code = code;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- SSRF guard ----
const blockList = new net.BlockList();
for (const [addr, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]
]) blockList.addSubnet(addr, prefix, "ipv4");
for (const [addr, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b:1::", 48], ["100::", 64], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]
]) blockList.addSubnet(addr, prefix, "ipv6");

export function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return blockList.check(address, "ipv4");
  if (family === 6) {
    // IPv4-mapped (::ffff:a.b.c.d) and NAT64 (64:ff9b::a.b.c.d) embed an IPv4 address
    const embedded = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (embedded) return blockList.check(embedded[1], "ipv4");
    return blockList.check(address, "ipv6");
  }
  return true; // not an IP at all: refuse
}

// ---- per-host scheduling ----
const hostQueues = new Map();  // host -> tail promise of the request chain
const hostNextAt = new Map();  // host -> earliest timestamp the next request may start

function scheduleForHost(host, intervalMs, task) {
  const prev = hostQueues.get(host) || Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    const wait = (hostNextAt.get(host) || 0) - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await task();
    } finally {
      hostNextAt.set(host, Math.max(hostNextAt.get(host) || 0, Date.now() + intervalMs));
    }
  });
  hostQueues.set(host, run);
  run.catch(() => {}).finally(() => { if (hostQueues.get(host) === run) hostQueues.delete(host); });
  return run;
}

function parseRetryAfter(value) {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

// Decode a body using the charset from Content-Type, falling back to <meta charset> sniffing.
function decodeBody(buf, contentType = "") {
  let charset = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  if (!charset) {
    const head = buf.subarray(0, 4096).toString("latin1");
    charset = /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1];
  }
  try {
    return new TextDecoder(charset || "utf-8").decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

function looksLikeBotChallenge(status, body) {
  if (![403, 429, 503].includes(status)) return false;
  return /cf-browser-verification|challenge-platform|cf_chl_|Just a moment\.\.\.|Attention Required! \| Cloudflare|captcha-delivery\.com|px-captcha/i.test(body);
}

export function createPoliteFetcher({
  userAgent,                    // full User-Agent header, e.g. "MYOTextBot/1.4 (+https://example.org/bot.html)"
  robotsToken,                  // product token matched against robots.txt groups, e.g. "MYOTextBot"
  robotsPolicy = "warn",        // "warn": fetch anyway and report; "block": refuse disallowed URLs
  minHostIntervalMs = 1000,     // default spacing between requests to one host
  maxCrawlDelayMs = 60_000,     // cap on Crawl-delay so one site can't stall an export forever
  timeoutMs = 20_000,
  maxRedirects = 5,
  allowPrivateNetworks = false,
  logger = console
}) {
  const safeLookup = (hostname, options, cb) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return cb(err);
      if (!allowPrivateNetworks) {
        const bad = addresses.find(a => isPrivateAddress(a.address));
        if (bad) return cb(new FetchPolicyError(`Refusing to connect to private network address for ${hostname}`, "PRIVATE_ADDRESS"));
      }
      if (options.all) cb(null, addresses);
      else cb(null, addresses[0].address, addresses[0].family);
    });
  };
  const dispatcher = new Agent({ connect: { lookup: safeLookup, timeout: 10_000 }, keepAliveTimeout: 10_000 });

  function assertFetchableUrl(rawUrl) {
    let u;
    try { u = new URL(rawUrl); } catch { throw new FetchPolicyError(`Invalid URL: ${rawUrl}`, "INVALID_URL"); }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new FetchPolicyError(`Only http(s) URLs can be fetched: ${rawUrl}`, "INVALID_URL");
    if (u.username || u.password) throw new FetchPolicyError("URLs with embedded credentials are not allowed", "INVALID_URL");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (!allowPrivateNetworks && (net.isIP(host) ? isPrivateAddress(host) : /^localhost$|\.localhost$|\.local$|\.internal$/i.test(host))) {
      throw new FetchPolicyError(`Refusing to fetch private network address: ${u.hostname}`, "PRIVATE_ADDRESS");
    }
    return u;
  }

  // Low-level single request with manual redirects (each hop is re-validated) and a size cap.
  async function rawRequest(url, { headers = {}, maxBytes }) {
    let current = assertFetchableUrl(url);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const res = await undiciFetch(current, {
        dispatcher,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": userAgent, ...headers }
      });
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get("location")) {
        await res.body?.cancel();
        current = assertFetchableUrl(new URL(res.headers.get("location"), current).href);
        continue;
      }
      const declared = Number(res.headers.get("content-length") || 0);
      if (maxBytes && declared > maxBytes) {
        await res.body?.cancel();
        throw new FetchPolicyError(`Response too large (${declared} bytes) from ${current.href}`, "TOO_LARGE");
      }
      const chunks = [];
      let size = 0;
      if (res.body) {
        for await (const chunk of res.body) {
          size += chunk.length;
          if (maxBytes && size > maxBytes) {
            throw new FetchPolicyError(`Response too large (over ${maxBytes} bytes) from ${current.href}`, "TOO_LARGE");
          }
          chunks.push(chunk);
        }
      }
      return { status: res.status, headers: res.headers, body: Buffer.concat(chunks), finalUrl: current.href };
    }
    throw new FetchPolicyError(`Too many redirects for ${url}`, "TOO_MANY_REDIRECTS");
  }

  // ---- robots.txt ----
  const ROBOTS_TTL_MS = 24 * 60 * 60 * 1000;
  const robotsCache = new Map(); // origin -> { robots, status, fetchedAt }

  async function loadRobots(origin) {
    const hit = robotsCache.get(origin);
    if (hit && Date.now() - hit.fetchedAt < ROBOTS_TTL_MS) return hit;
    const robotsUrl = `${origin}/robots.txt`;
    let entry;
    try {
      const res = await scheduleForHost(new URL(origin).host, minHostIntervalMs,
        () => rawRequest(robotsUrl, { headers: { Accept: "text/plain,*/*;q=0.5" }, maxBytes: 512 * 1024 }));
      if (res.status >= 200 && res.status < 300) {
        entry = { robots: robotsParser(robotsUrl, decodeBody(res.body, res.headers.get("content-type") || "")), status: "ok" };
      } else if (res.status >= 400 && res.status < 500) {
        entry = { robots: null, status: "none" };             // RFC 9309: unavailable => no restrictions
      } else {
        entry = { robots: null, status: "unreachable" };      // RFC 9309: server error => assume disallow
      }
    } catch (err) {
      if (err instanceof FetchPolicyError) throw err;
      entry = { robots: null, status: "unreachable" };
    }
    entry.fetchedAt = Date.now();
    robotsCache.set(origin, entry);
    return entry;
  }

  // Returns { allowed, crawlDelayMs, reason }
  async function checkRobots(url) {
    const u = assertFetchableUrl(url);
    const { robots, status } = await loadRobots(u.origin);
    if (status === "none") return { allowed: true, crawlDelayMs: 0, reason: null };
    if (status === "unreachable") {
      return { allowed: false, crawlDelayMs: 0, reason: `robots.txt for ${u.host} could not be retrieved (server error), so automated access is presumed disallowed` };
    }
    const allowed = robots.isAllowed(u.href, robotsToken) !== false;
    const delaySec = Number(robots.getCrawlDelay(robotsToken) || 0);
    return {
      allowed,
      crawlDelayMs: Math.min(maxCrawlDelayMs, Math.max(0, delaySec * 1000)),
      reason: allowed ? null : `robots.txt for ${u.host} disallows automated access to ${u.pathname}`
    };
  }

  // ---- HTTP revalidation cache (ETag / Last-Modified / max-age) ----
  const CACHE_MAX_ENTRIES = 100;
  const CACHE_MAX_BYTES = 64 * 1024 * 1024;
  const httpCache = new Map(); // url -> { status, headers, body, finalUrl, etag, lastModified, freshUntil }
  let httpCacheBytes = 0;

  function cacheGet(url) {
    const hit = httpCache.get(url);
    if (hit) { httpCache.delete(url); httpCache.set(url, hit); } // LRU touch
    return hit;
  }
  function cachePut(url, res) {
    const cc = res.headers.get("cache-control") || "";
    if (/no-store|private/i.test(cc) || res.body.length > CACHE_MAX_BYTES / 4) return;
    const etag = res.headers.get("etag");
    const lastModified = res.headers.get("last-modified");
    const maxAge = Number(/max-age=(\d+)/i.exec(cc)?.[1] || 0);
    if (!etag && !lastModified && !maxAge) return;
    const old = httpCache.get(url);
    if (old) { httpCacheBytes -= old.body.length; httpCache.delete(url); }
    httpCache.set(url, { ...res, etag, lastModified, freshUntil: Date.now() + Math.min(maxAge, 3600) * 1000 });
    httpCacheBytes += res.body.length;
    for (const [k, v] of httpCache) {
      if (httpCache.size <= CACHE_MAX_ENTRIES && httpCacheBytes <= CACHE_MAX_BYTES) break;
      httpCache.delete(k);
      httpCacheBytes -= v.body.length;
    }
  }

  // ---- main entry point ----
  // Returns { status, headers, body (Buffer), finalUrl, warnings[] }
  async function politeFetch(url, { accept = "*/*", maxBytes = 15 * 1024 * 1024, skipRobots = false, retries = 2 } = {}) {
    const u = assertFetchableUrl(url);
    const warnings = [];
    let intervalMs = minHostIntervalMs;

    if (!skipRobots) {
      const verdict = await checkRobots(u.href);
      intervalMs = Math.max(intervalMs, verdict.crawlDelayMs);
      if (!verdict.allowed) {
        if (robotsPolicy === "block") throw new FetchPolicyError(`${verdict.reason}.`, "ROBOTS_DISALLOWED");
        warnings.push(verdict.reason);
        logger.warn(`⚠ ${verdict.reason} (fetching anyway, ROBOTS_POLICY=warn)`);
      }
    }

    const cached = cacheGet(u.href);
    if (cached && cached.freshUntil > Date.now()) return { ...cached, warnings };

    const headers = { Accept: accept, "Accept-Language": "en-US,en;q=0.8" };
    if (cached?.etag) headers["If-None-Match"] = cached.etag;
    if (cached?.lastModified) headers["If-Modified-Since"] = cached.lastModified;

    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await scheduleForHost(u.host, intervalMs, () => rawRequest(u.href, { headers, maxBytes }));
      } catch (err) {
        const transient = !(err instanceof FetchPolicyError) && attempt < 1;
        if (!transient) throw err;
        await sleep(2000 + Math.random() * 1000);
        continue;
      }

      if (res.status === 304 && cached) {
        cachePut(u.href, { ...cached, headers: res.headers.get("etag") ? res.headers : cached.headers });
        return { ...cached, warnings };
      }

      if (res.status === 429 || res.status === 503) {
        const retryAfterMs = parseRetryAfter(res.headers.get("retry-after")) ?? (2 ** attempt) * 5000;
        // Make every other request to this host wait as well
        hostNextAt.set(u.host, Math.max(hostNextAt.get(u.host) || 0, Date.now() + retryAfterMs));
        const body = decodeBody(res.body, res.headers.get("content-type") || "");
        if (looksLikeBotChallenge(res.status, body)) {
          throw new FetchPolicyError(`Site requires browser verification (bot protection). Cannot fetch: ${u.href}`, "BOT_CHALLENGE");
        }
        if (attempt < retries && retryAfterMs <= maxCrawlDelayMs) {
          logger.warn(`⚠ ${u.host} responded ${res.status}; waiting ${Math.round(retryAfterMs / 1000)}s before retrying`);
          continue;
        }
        throw new FetchPolicyError(`${u.host} asked us to slow down (HTTP ${res.status}). Try again later.`, "RATE_LIMITED");
      }

      if (res.status === 403) {
        const body = decodeBody(res.body, res.headers.get("content-type") || "");
        if (looksLikeBotChallenge(res.status, body)) {
          throw new FetchPolicyError(`Site requires browser verification (bot protection). Cannot fetch: ${u.href}`, "BOT_CHALLENGE");
        }
      }

      if (res.status < 200 || res.status >= 300) {
        throw new FetchPolicyError(`HTTP ${res.status} from ${u.href}`, "HTTP_ERROR");
      }

      cachePut(u.href, res);
      return { ...res, warnings };
    }
  }

  async function fetchText(url, opts = {}) {
    const res = await politeFetch(url, { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", ...opts });
    return { ...res, text: decodeBody(res.body, res.headers.get("content-type") || "") };
  }

  return { politeFetch, fetchText, checkRobots, assertFetchableUrl, userAgent };
}
