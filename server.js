// ---- early diagnostics ----
console.log("Booting server.js...");

// Simple error handlers - monitoring alerts will be added after Mailgun is configured
process.on("uncaughtException", e => { 
  console.error("UNCAUGHT EXCEPTION:", e); 
  process.exit(1); 
});

process.on("unhandledRejection", e => { 
  console.error("UNHANDLED REJECTION:", e); 
  process.exit(1); 
});

// ---- imports ----
import express from "express";
import path from "path";
import fs from "fs";
import os from "os";
import { fileURLToPath } from "url";
import multer from "multer";
import Database from "better-sqlite3";
import { spawn } from "child_process";
import { nanoid } from "nanoid";
import mime from "mime-types";
import session from "express-session";
import Mailgun from "mailgun.js";
import helmet from "helmet";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { createPoliteFetcher } from "./lib/fetcher.js";
import { createExporter } from "./lib/exporter.js";
import { createBundle, readBundle } from "./lib/projectBundle.js";
import { cleanFileName } from "./lib/filenames.js";
import { escapeHtml, normalizeUrlMaybe } from "./lib/html.js";
import { SqliteSessionStore } from "./lib/sessionStore.js";
import {
  hashPassword, verifyPassword, needsRehash, isPasswordHash, DUMMY_HASH,
  validatePasswordStrength, generateToken, hashToken
} from "./lib/passwords.js";

// Load environment variables from .env (Node built-in; existing env vars win)
try { process.loadEnvFile(); } catch (err) { if (err.code !== "ENOENT") throw err; }

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const IS_PROD = process.env.NODE_ENV === "production";
const PORT = process.env.PORT || 8080;
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8")).version;

// Public origin used in emailed links and the crawler's User-Agent. Never derived from the
// request's Host header, which an attacker controls (password-reset link poisoning).
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");
if (IS_PROD && !process.env.PUBLIC_BASE_URL) {
  console.warn("⚠ PUBLIC_BASE_URL is not set; emailed links will point at localhost");
}

const SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET === "change-me-to-a-random-string") {
  if (IS_PROD) {
    console.error("SESSION_SECRET must be set to a long random value in production");
    process.exit(1);
  }
  console.warn("⚠ SESSION_SECRET not set; using an insecure development secret");
}

// ---- outbound fetching: honest bot identity, robots.txt, per-host politeness ----
const BOT_TOKEN = "MYOTextBot";
const USER_AGENT = `${BOT_TOKEN}/${APP_VERSION} (+${PUBLIC_BASE_URL}/bot.html${process.env.BOT_CONTACT_EMAIL ? `; ${process.env.BOT_CONTACT_EMAIL}` : ""})`;
const fetcher = createPoliteFetcher({
  userAgent: USER_AGENT,
  robotsToken: BOT_TOKEN,
  robotsPolicy: process.env.ROBOTS_POLICY === "block" ? "block" : "warn",
  minHostIntervalMs: Number(process.env.FETCH_MIN_HOST_INTERVAL_MS || 1000),
  allowPrivateNetworks: process.env.FETCH_ALLOW_PRIVATE_NETWORKS === "true"
});

const app = express();

// Trust proxy - required for nginx/Cloudflare SSL
app.set('trust proxy', 1);

// Security headers. All scripts/styles are served from this origin (no CDNs), so the CSP is strict.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: IS_PROD ? [] : null
    }
  },
  strictTransportSecurity: IS_PROD ? { maxAge: 31536000, includeSubDomains: true } : false
}));

app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
// Express 5 leaves req.body undefined when no body was parsed; routes expect an object
app.use((req, _res, next) => { req.body ??= {}; next(); });

// CSRF defence in depth (on top of SameSite cookies): reject cross-site state-changing API calls.
const PUBLIC_HOST = new URL(PUBLIC_BASE_URL).host;
app.use("/api", (req, res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  const origin = req.get("origin");
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch {}
    if (host === req.host || host === PUBLIC_HOST) return next();
    return res.status(403).json({ error: "Cross-origin request blocked" });
  }
  if (req.get("sec-fetch-site") === "cross-site") return res.status(403).json({ error: "Cross-origin request blocked" });
  next();
});

// ---- rate limiting ----
function limiter({ windowMinutes, limit, message, ...rest }) {
  return rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: message },
    ...rest
  });
}
const apiLimiter = limiter({ windowMinutes: 15, limit: 600, message: "Too many requests. Please slow down and try again shortly." });
// Per IP+username, counting only failures, so a typo-prone user isn't locked out by successes
const loginLimiter = limiter({
  windowMinutes: 15, limit: 10, skipSuccessfulRequests: true,
  message: "Too many failed login attempts. Please wait 15 minutes and try again.",
  keyGenerator: req => `${ipKeyGenerator(req.ip)}|${String(req.body?.username || "").toLowerCase()}`
});
// Per username across all IPs, to slow distributed guessing against one account
const loginAccountLimiter = limiter({
  windowMinutes: 60, limit: 30, skipSuccessfulRequests: true,
  message: "Too many failed login attempts for this account. Please try again later or reset your password.",
  keyGenerator: req => `acct|${String(req.body?.username || "").toLowerCase()}`
});
const emailLimiter = limiter({ windowMinutes: 60, limit: 5, message: "Too many requests. Please try again in an hour." });
// Endpoints that make the server fetch third-party sites or run Pandoc
const heavyLimiter = limiter({ windowMinutes: 10, limit: 30, message: "Too many fetch/export requests. Please wait a few minutes." });
app.use("/api", apiLimiter);

// ---- sessions ----
// Store is attached once the database is open (below); express-session reads it lazily.
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
let sessionStore = null;
let sessionMiddleware = null;
app.use((req, res, next) => sessionMiddleware(req, res, next));

function requireAuth(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Auth required" });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.session.user) return res.status(401).json({ error: "Auth required" });
  if (!req.session.user.is_admin) return res.status(403).json({ error: "Admin access required" });
  next();
}

function canUserEditProject(user, project) {
  if (!user || !project) return false;
  return !!user.is_admin || user.username === project.author_username;
}

function getEditableProjectOrDeny(req, res) {
  const p = getProject.get(req.params.id);
  if (!p) {
    res.status(404).json({ error: "Project not found" });
    return null;
  }
  if (!canUserEditProject(req.session.user, p)) {
    res.status(403).json({ error: "Permission denied. You can only edit your own projects. Use Copy and Edit." });
    return null;
  }
  return p;
}

// Creating, copying, or importing a project requires confirming the copyright statement
function requireCopyrightAck(req, res, next) {
  if (req.body.copyrightAck === true || req.body.copyrightAck === "true") return next();
  res.status(400).json({ error: "Please confirm the copyright statement to continue." });
}

function parseVersion(v) { // "v3" or "v3.2"
  const m = /^v(\d+)(?:\.(\d+))?$/.exec(v || "v1");
  return { major: Number(m?.[1] || 1), minor: m?.[2] ? Number(m[2]) : null };
}
function versionToText(major, minor = null) {
  return minor == null ? `v${major}` : `v${major}.${minor}`;
}

// ---- dirs (ENV override; avoid iCloud by setting MYOT_DATA_DIR) ----
const DATA_DIR    = process.env.MYOT_DATA_DIR || path.join(process.cwd(), "data");
const DB_PATH     = path.join(DATA_DIR, "db.sqlite");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const EXPORTS_DIR = path.join(DATA_DIR, "exports");
const TMP_DIR     = path.join(DATA_DIR, "tmp");

for (const d of [DATA_DIR, UPLOADS_DIR, EXPORTS_DIR, TMP_DIR]) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

// Clean up old temp directories on startup (older than 24 hours)
try {
  const tempDirs = fs.readdirSync(TMP_DIR);
  const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
  let cleanedCount = 0;
  
  for (const dir of tempDirs) {
    if (!dir.startsWith('build-') && !dir.startsWith('cache-')) continue;
    const dirPath = path.join(TMP_DIR, dir);
    try {
      const stats = fs.statSync(dirPath);
      if (stats.isDirectory() && stats.mtimeMs < oneDayAgo) {
        fs.rmSync(dirPath, { recursive: true, force: true });
        cleanedCount++;
      }
    } catch (err) {
      // Skip if can't stat or remove
    }
  }
  if (cleanedCount > 0) {
    console.log(`✓ Cleaned up ${cleanedCount} old temp directories`);
  }
} catch (err) {
  console.warn('⚠ Failed to cleanup temp directories:', err.message);
}

// ---- sqlite ----
const db = new Database(DB_PATH);
// Using DELETE mode instead of WAL to reduce I/O pressure in VM environment
db.pragma("journal_mode = DELETE");
db.pragma("foreign_keys = ON");

db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  options_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  author_username TEXT,
  original_author_username TEXT,
  version_text TEXT,
  original_major INTEGER,
  parent_project_id TEXT,
  is_copy INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  source_url TEXT,
  local_path TEXT,
  options_json TEXT NOT NULL,
  cached_content TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

db.exec(`
UPDATE items
SET options_json='{}'
WHERE options_json IS NULL OR TRIM(options_json) = '';
UPDATE projects
SET options_json='{}'
WHERE options_json IS NULL OR TRIM(options_json) = '';
`);

// Add cached_content column if it doesn't exist (migration)
const hasColumn = db.prepare(`PRAGMA table_info(items)`).all().some(col => col.name === 'cached_content');
if (!hasColumn) {
  console.log('Adding cached_content column to items table...');
  db.exec(`ALTER TABLE items ADD COLUMN cached_content TEXT`);
}

// Who confirmed the copyright statement for a project, and when (migration)
const projectColumns = new Set(db.prepare(`PRAGMA table_info(projects)`).all().map(c => c.name));
for (const col of ["copyright_ack_by", "copyright_ack_at"]) {
  if (!projectColumns.has(col)) db.exec(`ALTER TABLE projects ADD COLUMN ${col} TEXT`);
}

// ---- users & versioning schema ----
db.exec(`
CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  password TEXT NOT NULL,
  first_name TEXT NOT NULL DEFAULT '',
  last_name  TEXT NOT NULL DEFAULT '',
  affiliation TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS version_log (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  actor_username TEXT NOT NULL,
  action TEXT NOT NULL,
  from_version TEXT,
  to_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  comment_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users (username) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS access_requests (
  id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT NOT NULL,
  affiliation TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  reviewed_by TEXT,
  reviewed_at TEXT
);

CREATE TABLE IF NOT EXISTS password_tokens (
  token_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  created_at TEXT NOT NULL
);
`);

// One-time migration: hash any passwords still stored in plaintext.
{
  const plaintextUsers = db.prepare(`SELECT username, password FROM users`).all().filter(u => !isPasswordHash(u.password));
  if (plaintextUsers.length) {
    console.log(`Hashing ${plaintextUsers.length} plaintext password(s)...`);
    const setHash = db.prepare(`UPDATE users SET password=? WHERE username=?`);
    for (const u of plaintextUsers) setHash.run(await hashPassword(u.password), u.username);
    console.log("✓ Password migration complete");
  }
}

// First-run admin bootstrap from env (replaces the old hardcoded dev admin seed)
{
  const haveAdmin = db.prepare(`SELECT 1 FROM users WHERE is_admin=1 LIMIT 1`).get();
  const bootUser = process.env.BOOTSTRAP_ADMIN_USERNAME;
  const bootPass = process.env.BOOTSTRAP_ADMIN_PASSWORD;
  if (!haveAdmin && bootUser && bootPass) {
    const problem = validatePasswordStrength(bootPass, { username: bootUser });
    if (problem) {
      console.error(`BOOTSTRAP_ADMIN_PASSWORD rejected: ${problem}`);
    } else {
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO users (username,password,first_name,last_name,affiliation,email,is_admin,created_at,updated_at)
        VALUES (?,?,?,?,?,?,1,?,?)`).run(bootUser, await hashPassword(bootPass), 'Admin', '', '', bootUser.includes('@') ? bootUser : '', now, now);
      console.log(`✓ Created bootstrap admin '${bootUser}'. Remove BOOTSTRAP_ADMIN_PASSWORD from .env now.`);
    }
  } else if (!haveAdmin) {
    console.warn("⚠ No admin user exists. Set BOOTSTRAP_ADMIN_USERNAME and BOOTSTRAP_ADMIN_PASSWORD in .env and restart.");
  }
}

// Sessions persist in SQLite so restarts don't log everyone out
sessionStore = new SqliteSessionStore(db, { defaultTtlMs: SESSION_MAX_AGE_MS });
sessionMiddleware = session({
  name: "myot.sid",
  secret: SESSION_SECRET || "dev-secret-change-me",
  store: sessionStore,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: "lax",
    maxAge: SESSION_MAX_AGE_MS
  }
});

// Seed version_log for projects missing entries
const projects = db.prepare('SELECT id, author_username, original_author_username, version_text, original_major FROM projects').all();
const hasLog = db.prepare('SELECT 1 FROM version_log WHERE project_id=? LIMIT 1');
for (const p of projects) {
  if (!hasLog.get(p.id)) {
    db.prepare(`INSERT INTO version_log (id,project_id,actor_username,action,from_version,to_version,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      nanoid(12), p.id, p.author_username || 'andrew', 'create', null, p.version_text || 'v1', new Date().toISOString()
    );
  }
}
const insertProject = db.prepare(`
  INSERT INTO projects (id,name,options_json,created_at,updated_at)
  VALUES (@id,@name,@options,@now,@now)
`);
const updateProject = db.prepare(`
  UPDATE projects SET name=@name, options_json=@options, updated_at=@now WHERE id=@id
`);
const setCopyrightAck = db.prepare(`UPDATE projects SET copyright_ack_by=?, copyright_ack_at=? WHERE id=?`);
const insertLog     = db.prepare(`
  INSERT INTO version_log (id,project_id,actor_username,action,from_version,to_version,created_at) VALUES (?,?,?,?,?,?,?)
`);
const getProject    = db.prepare(`SELECT * FROM projects WHERE id=?`);
const listProjects  = db.prepare(`SELECT id,name,options_json,created_at,updated_at,author_username FROM projects ORDER BY updated_at DESC`);
const deleteProject = db.prepare(`DELETE FROM projects WHERE id=?`);

const insertItem = db.prepare(`
  INSERT INTO items (id,project_id,position,type,title,source_url,local_path,options_json,cached_content,created_at,updated_at)
  VALUES (@id,@project_id,@position,@type,@title,@source_url,@local_path,@options,@cached_content,@now,@now)
`);
const getItems            = db.prepare(`SELECT * FROM items WHERE project_id=? ORDER BY position ASC`);
const getItemById         = db.prepare(`SELECT * FROM items WHERE id=? AND project_id=?`);
const updateItemPositions = db.prepare(`UPDATE items SET position=? WHERE id=?`);
const deleteItem          = db.prepare(`DELETE FROM items WHERE id=?`);

const updateItemRow = db.prepare(`
  UPDATE items
  SET title=@title,
      type=@type,
      source_url=@source_url,
      options_json=@options_json,
      updated_at=@now
  WHERE id=@id AND project_id=@project_id
`);

// ---- uploads ----
// We will store file.filename in DB (just the name), not absolute file.path
const storage = multer.diskStorage({
  destination: function (_req, _file, cb) { cb(null, UPLOADS_DIR); },
  filename: function (_req, file, cb) {
    const ext = mime.extension(file.mimetype) || path.extname(file.originalname).replace(/[^a-z0-9]/gi, "");
    cb(null, `${Date.now()}-${nanoid(6)}.${ext || "bin"}`);
  }
});
const ALLOWED_UPLOAD_TYPES = /^(application\/pdf|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|image\/(png|jpe?g|gif|webp|svg\+xml)|text\/csv|application\/vnd\.ms-excel|text\/plain)$/;
const upload = multer({
  storage,
  limits: { fileSize: Number(process.env.MAX_UPLOAD_MB || 50) * 1024 * 1024, files: 1, fields: 20 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_UPLOAD_TYPES.test(file.mimetype)) return cb(null, true);
    cb(Object.assign(new Error("Only DOCX, PDF, image, or CSV files are supported"), { status: 400 }));
  }
});

// ---- Mailgun configuration ----
const MAILGUN_API_KEY = process.env.MAILGUN_API_KEY || '';
const MAILGUN_DOMAIN = process.env.MAILGUN_DOMAIN || 'mg.myotext.org';
const FROM_EMAIL = 'MYOText Admin <admin@mg.myotext.org>';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'avarsanyi2@nebraska.edu';

let mgClient = null;
if (MAILGUN_API_KEY && MAILGUN_DOMAIN) {
  const mailgun = new Mailgun(FormData); // Node's built-in FormData
  mgClient = mailgun.client({
    username: 'api',
    key: MAILGUN_API_KEY
  });
  console.log('✓ Mailgun configured for monitoring alerts');
} else {
  console.warn('⚠ Mailgun not configured - monitoring alerts will be logged only');
}

// Alert tracking to prevent spam
const alertCache = new Map(); // key -> timestamp of last alert
const ALERT_COOLDOWN = 60 * 60 * 1000; // 1 hour between same alerts

async function sendMonitoringAlert(subject, message, severity = 'warning') {
  try {
    const cacheKey = `${severity}:${subject}`;
    const lastAlert = alertCache.get(cacheKey);
    
    // Rate limit: don't send same alert within cooldown period
    if (lastAlert && (Date.now() - lastAlert) < ALERT_COOLDOWN) {
      console.log(`[ALERT SUPPRESSED] ${subject} (sent ${Math.round((Date.now() - lastAlert) / 60000)} min ago)`);
      return;
    }
    
    const timestamp = new Date().toISOString();
    const fullMessage = `[${severity.toUpperCase()}] ${timestamp}\n\n${message}\n\nServer: ${process.env.HOSTNAME || 'MYOText Instance'}\nPID: ${process.pid}`;
    
    console.error(`[MONITORING ALERT] ${subject}\n${fullMessage}`);
    
    alertCache.set(cacheKey, Date.now());
    
    if (mgClient) {
      await sendEmail({
        to: ADMIN_EMAIL,
        subject: `[MYOText ${severity.toUpperCase()}] ${subject}`,
        text: fullMessage
      });
      console.log(`✓ Alert email sent to ${ADMIN_EMAIL}`);
    }
  } catch (err) {
    // Never let monitoring break the application
    console.error('Monitoring alert failed:', err.message);
  }
}

async function sendEmail({ to, subject, text, html }) {
  if (!mgClient) {
    console.warn('Mailgun not configured. Email would be sent to:', to);
    console.log('Subject:', subject);
    console.log('Text:', text);
    return { success: false, error: 'Mailgun not configured' };
  }
  
  try {
    const messageData = {
      from: FROM_EMAIL,
      to: Array.isArray(to) ? to : [to],
      subject: subject
    };
    
    if (text) messageData.text = text;
    if (html) messageData.html = html;
    
    const result = await mgClient.messages.create(MAILGUN_DOMAIN, messageData);
    console.log('Email sent successfully:', result.id);
    return { success: true, id: result.id };
  } catch (err) {
    console.error('Failed to send email:', err);
    return { success: false, error: err.message };
  }
}

// ---- users & password links ----
const RESET_TOKEN_TTL_MS = 30 * 60 * 1000;          // "forgot password" links
const WELCOME_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // set-password link sent on approval
const insertUserStmt = db.prepare(`INSERT INTO users (username, password, first_name, last_name, affiliation, email, is_admin, created_at, updated_at)
  VALUES (@username, @password, @first_name, @last_name, @affiliation, @email, @is_admin, @now, @now)`);

// Single place users are created, so every password is validated and hashed.
// Pass password: null to create an account that can only be activated via a set-password link.
async function createUser({ username, password, first_name = "", last_name = "", affiliation = "", email = "", is_admin = false }) {
  let stored;
  if (password == null) {
    stored = await hashPassword(generateToken()); // unguessable; the user sets their own
  } else {
    const problem = validatePasswordStrength(password, { username, email });
    if (problem) throw Object.assign(new Error(problem), { status: 400 });
    stored = await hashPassword(password);
  }
  insertUserStmt.run({ username, password: stored, first_name, last_name, affiliation, email, is_admin: is_admin ? 1 : 0, now: nowISO() });
}

async function setUserPassword(username, password, { keepSessionId = null } = {}) {
  db.prepare(`UPDATE users SET password=?, updated_at=? WHERE username=?`).run(await hashPassword(password), nowISO(), username);
  db.prepare(`UPDATE password_tokens SET used_at=? WHERE username=? AND used_at IS NULL`).run(Date.now(), username);
  sessionStore.destroyUserSessions(username, keepSessionId);
}

// Returns a link like https://site/#reset=<token>. The token lives in the URL fragment so it
// is never sent to the server in request lines, logs, or Referer headers.
function createPasswordLink(username, purpose) {
  const token = generateToken();
  const ttl = purpose === "welcome" ? WELCOME_TOKEN_TTL_MS : RESET_TOKEN_TTL_MS;
  db.prepare(`INSERT INTO password_tokens (token_hash, username, purpose, expires_at, created_at) VALUES (?,?,?,?,?)`)
    .run(hashToken(token), username, purpose, Date.now() + ttl, nowISO());
  return `${PUBLIC_BASE_URL}/#reset=${token}`;
}

async function sendPasswordResetEmail(user) {
  const link = createPasswordLink(user.username, "reset");
  const name = user.first_name || "there";
  await sendEmail({
    to: user.email || user.username,
    subject: "Reset your MYOText password",
    text: `Hello ${name},\n\nSomeone (hopefully you) asked to reset the password for your MYOText account (${user.username}).\n\nSet a new password here (link expires in 30 minutes):\n${link}\n\nIf you didn't ask for this, you can ignore this email; your password won't change.\n\nBest regards,\nMYOText Team`,
    html: `<h2>Reset your password</h2>\n<p>Hello ${escapeHtml(name)},</p>\n<p>Someone (hopefully you) asked to reset the password for your MYOText account (${escapeHtml(user.username)}).</p>\n<p><a href="${escapeHtml(link)}">Set a new password</a> (link expires in 30 minutes).</p>\n<p>If you didn't ask for this, you can ignore this email; your password won't change.</p>\n<p>Best regards,<br>MYOText Team</p>`
  });
}

// ---- utils ----
const nowISO = () => new Date().toISOString();

// Small helper must be defined before use in routes
function safeParseJSON(s, fallback = {}) {
  try { return JSON.parse(s); } catch { return fallback; }
}

function setProgress(id, patch) {
  const cur = PROGRESS.get(id) || {};
  const next = { ...cur, ...patch, updatedAt: Date.now() };
  PROGRESS.set(id, next);
  return next;
}

const PROGRESS = new Map(); // id -> { step, total, message, done, error, output }

// Static UI
app.use(express.static(path.join(__dirname, "public")));
app.get("/LICENSE", (_req, res) => res.type("text/plain").sendFile(path.join(__dirname, "LICENSE")));
// Front-end libraries are served from node_modules rather than third-party CDNs (strict CSP)
const SORTABLE_JS = path.join(__dirname, "node_modules", "sortablejs", "Sortable.min.js");
app.get("/vendor/Sortable.min.js", (_req, res) => res.sendFile(SORTABLE_JS, { maxAge: "7d" }));

function resolveLocalPath(p) {
  if (!p) return null;
  if (path.isAbsolute(p) && fs.existsSync(p)) return p; // legacy absolute path that still exists
  const base = path.basename(p);
  const candidate = path.join(UPLOADS_DIR, base);
  return fs.existsSync(candidate) ? candidate : null;
}

const getPersonStmt = db.prepare(`SELECT first_name, last_name, affiliation FROM users WHERE username=?`);
const { exportProject, cacheUrlContent } = createExporter({
  fetcher,
  getPerson: username => getPersonStmt.get(username),
  resolveUpload: resolveLocalPath,
  exportsDir: EXPORTS_DIR,
  tmpDir: TMP_DIR
});

// ---- routes ----
app.get("/api/projects", (_req, res) => {
  const rows = listProjects.all();
  res.json(rows.map(r => ({ ...r, options: safeParseJSON(r.options_json, {}) })));
});

app.post("/api/projects", requireAuth, requireCopyrightAck, (req, res) => {
  const id = nanoid(10);
  const name = String(req.body.name || "").trim().slice(0, 200) || "Untitled Project";
  const options = req.body.options || { showPageNumbers: true, includeToc: true };
  const actor = req.session.user.username;
  createProject({ id, name, options, actor, action: "create" });
  res.json({ id, name, options, author_username: actor, version_text: 'v1' });
});

const createProject = db.transaction(({ id, name, options, actor, action }) => {
  const now = nowISO();
  insertProject.run({ id, name, options: JSON.stringify(options || {}), now });
  db.prepare(`UPDATE projects SET author_username=?, original_author_username=?, version_text='v1', original_major=1, is_copy=0 WHERE id=?`)
    .run(actor, actor, id);
  setCopyrightAck.run(actor, now, id);
  insertLog.run(nanoid(12), id, actor, action, null, 'v1', now);
});

// ---- project files: move a project to another project or another MYOTextbook site (admins) ----
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 50) * 1024 * 1024;
const MAX_IMPORT_BYTES = Number(process.env.MAX_IMPORT_MB || 250) * 1024 * 1024;
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_IMPORT_BYTES, files: 1, fields: 10 } });

app.get("/api/projects/:id/bundle", requireAdmin, heavyLimiter, async (req, res) => {
  const p = getProject.get(req.params.id);
  if (!p) return res.status(404).json({ error: "Project not found" });
  const items = getItems.all(p.id).map(i => ({ ...i, options: safeParseJSON(i.options_json, {}) }));
  const { data, missing } = await createBundle({
    project: { name: p.name, options: safeParseJSON(p.options_json, {}) }, items, resolveUpload: resolveLocalPath, appVersion: APP_VERSION
  });
  if (missing.length) res.set("X-Missing-Items", encodeURIComponent(JSON.stringify(missing)));
  res.attachment(cleanFileName(p.name, "zip")).type("application/zip").send(Buffer.from(data));
});

// Import into a new project, or add to the end of an existing one when projectId is given
app.post("/api/projects/import", requireAdmin, heavyLimiter, importUpload.single("file"), requireCopyrightAck, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a project file to import." });
  const actor = req.session.user.username;
  const target = req.body.projectId ? getProject.get(req.body.projectId) : null;
  if (req.body.projectId && !target) return res.status(404).json({ error: "Project not found" });

  const bundle = await readBundle(req.file.buffer, {
    assertFetchableUrl: fetcher.assertFetchableUrl, maxFileBytes: MAX_UPLOAD_BYTES, maxTotalBytes: MAX_IMPORT_BYTES * 2
  });
  const id = target?.id || nanoid(10);
  const written = [];
  let added = 0;
  try {
    for (const [name, bytes] of bundle.files) {
      written.push(path.join(UPLOADS_DIR, name));
      await fs.promises.writeFile(written.at(-1), bytes, { flag: "wx" });
    }
    db.transaction(() => {
      const now = nowISO();
      if (target) {
        setCopyrightAck.run(actor, now, id);
        db.prepare(`UPDATE projects SET updated_at=? WHERE id=?`).run(now, id);
        insertLog.run(nanoid(12), id, actor, "import", target.version_text, target.version_text || "v1", now);
      } else {
        createProject({ id, name: String(req.body.name || "").trim().slice(0, 200) || bundle.name, options: bundle.options, actor, action: "import" });
      }
      const existing = getItems.all(id);
      let position = existing.at(-1)?.position || 0;
      const hasTitlePage = existing.some(i => i.type === "titlepage");
      for (const it of bundle.items) {
        if (it.type === "titlepage" && hasTitlePage) continue; // a book has one title page; keep the project's own
        insertItem.run({ id: nanoid(10), project_id: id, position: ++position, type: it.type, title: it.title, source_url: it.source_url,
          local_path: it.local_path, options: JSON.stringify(it.options), cached_content: it.cached_content, now });
        added++;
      }
    })();
  } catch (err) {
    await Promise.all(written.map(f => fs.promises.rm(f, { force: true })));
    throw err;
  }
  res.json({ id, name: getProject.get(id).name, added });
});

app.get("/api/projects/:id", (req, res) => {
  const p = getProject.get(req.params.id);
  if (!p) return res.status(404).json({ error: "Not found" });
  const items = getItems.all(p.id);
  res.json({
    id: p.id,
    name: p.name,
    options: safeParseJSON(p.options_json, {}),
    items: items.map(i => ({ ...i, options: safeParseJSON(i.options_json, {}) })),
    parent_project_id: p.parent_project_id || null,
    author_username: p.author_username,
    original_author_username: p.original_author_username,
    version_text: p.version_text,
    created_at: p.created_at,
    updated_at: p.updated_at,
    ...(req.session.user ? { copyright_ack_by: p.copyright_ack_by, copyright_ack_at: p.copyright_ack_at } : {})
  });
});

app.put("/api/projects/:id", requireAuth, (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const actor = req.session.user?.username || p.author_username || "andrew";
  const name = (req.body.name ?? p.name).trim();
  const options = req.body.options ?? safeParseJSON(p.options_json, {});
  const cur = parseVersion(p.version_text || 'v1');
  const isOriginalAuthor = actor === (p.original_author_username || p.author_username);
  let next;
  if (isOriginalAuthor) {
    next = versionToText(cur.major + 1, null);
    db.prepare(`UPDATE projects SET original_major=? WHERE id=?`).run(cur.major + 1, p.id);
  } else {
    const baseMajor = p.original_major || cur.major;
    const minor = cur.minor == null ? 1 : (cur.minor + 1);
    next = versionToText(baseMajor, minor);
  }
  updateProject.run({ id: p.id, name, options: JSON.stringify(options || {}), now: nowISO() });
  db.prepare(`UPDATE projects SET author_username=?, version_text=?, updated_at=? WHERE id=?`).run(actor, next, nowISO(), p.id);
  db.prepare(`INSERT INTO version_log (id,project_id,actor_username,action,from_version,to_version,created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(nanoid(12), p.id, actor, 'save', p.version_text, next, nowISO());
  res.json({ ok: true, version: next });
});

app.get("/api/projects/:id/version-log", (req, res) => {
  const p = getProject.get(req.params.id);
  if (!p) return res.status(404).json({ error: "Project not found" });
  
  // Get version log entries for this project
  let versionLogs = db.prepare(`
    SELECT id, project_id, actor_username, action, from_version, to_version, created_at
    FROM version_log 
    WHERE project_id = ?
    ORDER BY created_at ASC
  `).all(req.params.id);
  
  // If this is a copy project, we need to include the original creator's entry
  if (p.is_copy && p.parent_project_id) {
    // Get the original creation entry from the parent project
    const originalCreationEntry = db.prepare(`
      SELECT id, project_id, actor_username, action, from_version, to_version, created_at
      FROM version_log 
      WHERE project_id = ? AND action = 'create'
      ORDER BY created_at ASC
      LIMIT 1
    `).get(p.parent_project_id);
    
    if (originalCreationEntry) {
      // Add the original creation entry at the beginning (oldest)
      versionLogs.unshift(originalCreationEntry);
    }
  }
  
  // Return in reverse chronological order (newest first) for display
  res.json(versionLogs.reverse());
});

// Comments endpoints
app.get("/api/projects/:id/comments", (req, res) => {
  const p = getProject.get(req.params.id);
  if (!p) return res.status(404).json({ error: "Project not found" });
  
  const comments = db.prepare(`
    SELECT c.id, c.project_id, c.user_id, c.comment_text, c.created_at, c.updated_at,
           u.first_name, u.last_name, u.affiliation
    FROM comments c
    JOIN users u ON c.user_id = u.username
    WHERE c.project_id = ?
    ORDER BY c.created_at DESC
  `).all(req.params.id);
  
  res.json(comments);
});

app.post("/api/projects/:id/comments", requireAuth, express.json(), (req, res) => {
  const p = getProject.get(req.params.id);
  if (!p) return res.status(404).json({ error: "Project not found" });
  
  const { comment_text } = req.body;
  if (typeof comment_text !== "string" || !comment_text.trim()) {
    return res.status(400).json({ error: "Comment text is required" });
  }
  if (comment_text.length > 10000) {
    return res.status(400).json({ error: "Comment is too long (10,000 characters max)" });
  }
  
  const commentId = nanoid(12);
  const now = nowISO();
  
  try {
    db.prepare(`
      INSERT INTO comments (id, project_id, user_id, comment_text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(commentId, req.params.id, req.session.user.username, comment_text.trim(), now, now);
    
    // Return the new comment with user info
    const newComment = db.prepare(`
      SELECT c.id, c.project_id, c.user_id, c.comment_text, c.created_at, c.updated_at,
             u.first_name, u.last_name, u.affiliation
      FROM comments c
      JOIN users u ON c.user_id = u.username
      WHERE c.id = ?
    `).get(commentId);
    
    res.json(newComment);
  } catch (err) {
    console.error("Error creating comment:", err);
    res.status(500).json({ error: "Failed to create comment" });
  }
});

app.delete("/api/comments/:commentId", requireAuth, (req, res) => {
  const comment = db.prepare(`SELECT user_id FROM comments WHERE id = ?`).get(req.params.commentId);
  if (!comment) return res.status(404).json({ error: "Comment not found" });
  
  // Only allow deletion by comment author or admin
  if (comment.user_id !== req.session.user.username && !req.session.user.is_admin) {
    return res.status(403).json({ error: "Not authorized to delete this comment" });
  }
  
  try {
    db.prepare(`DELETE FROM comments WHERE id = ?`).run(req.params.commentId);
    res.json({ ok: true });
  } catch (err) {
    console.error("Error deleting comment:", err);
    res.status(500).json({ error: "Failed to delete comment" });
  }
});

app.post("/api/projects/:id/copy", requireAuth, requireCopyrightAck, (req, res) => {
  const originalProject = getProject.get(req.params.id);
  if (!originalProject) return res.status(404).json({ error: "Project not found" });
  
  const actor = req.session.user.username;
  const copyId = nanoid(10);
  const now = nowISO();
  
  // Parse original version to determine copy version
  const originalVersion = parseVersion(originalProject.version_text || 'v1');
  const copyVersion = versionToText(originalVersion.major, 1); // e.g., v3 becomes v3.1
  
  try {
    // Create the copy project
    insertProject.run({
      id: copyId,
      name: `${originalProject.name} (Copy)`,
      options: originalProject.options_json,
      now
    });
    
    // Set copy metadata
    db.prepare(`
      UPDATE projects 
      SET author_username=?, original_author_username=?, version_text=?, 
          original_major=?, parent_project_id=?, is_copy=1 
      WHERE id=?
    `).run(
      actor,
      originalProject.original_author_username || originalProject.author_username || "andrew",
      copyVersion,
      originalVersion.major, // This preserves the major version being copied from
      req.params.id,
      copyId
    );
    setCopyrightAck.run(actor, now, copyId);
    
    // Copy all items from original project
    const originalItems = getItems.all(req.params.id);
    for (const item of originalItems) {
      insertItem.run({
        id: nanoid(10),
        project_id: copyId,
        position: item.position,
        type: item.type,
        title: item.title,
        source_url: item.source_url,
        local_path: item.local_path,
        options: item.options_json,
        cached_content: item.cached_content,
        now
      });
    }
    
    // Log copy action in original project's version log
    db.prepare(`
      INSERT INTO version_log (id,project_id,actor_username,action,from_version,to_version,created_at) 
      VALUES (?,?,?,?,?,?,?)
    `).run(
      nanoid(12),
      req.params.id, // Original project ID
      actor,
      'copy',
      originalProject.version_text,
      copyVersion,
      now
    );
    
    // Log creation action in copy project's version log
    db.prepare(`
      INSERT INTO version_log (id,project_id,actor_username,action,from_version,to_version,created_at) 
      VALUES (?,?,?,?,?,?,?)
    `).run(
      nanoid(12),
      copyId, // Copy project ID
      actor,
      'copy',
      originalProject.version_text,
      copyVersion,
      now
    );
    
    res.json({ 
      id: copyId, 
      name: `${originalProject.name} (Copy)`,
      version_text: copyVersion,
      author_username: actor
    });
    
  } catch (error) {
    console.error("Error creating copy:", error);
    res.status(500).json({ error: "Failed to create copy" });
  }
});

app.delete("/api/projects/:id", requireAuth, (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const currentUser = req.session.user;
  
  try {
    // Delete the project (CASCADE will automatically delete associated items)
    const result = deleteProject.run(req.params.id);
    
    if (result.changes === 0) {
      return res.status(404).json({ error: "Project not found" });
    }
    
    // Log the deletion
    const actor = currentUser?.username || "unknown";
    db.prepare(`INSERT INTO version_log (id,project_id,actor_username,action,from_version,to_version,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(nanoid(12), req.params.id, actor, 'delete', p.version_text, 'deleted', nowISO());
    
    res.json({ ok: true, message: "Project deleted successfully" });
  } catch (error) {
    console.error("Error deleting project:", error);
    res.status(500).json({ error: "Failed to delete project" });
  }
});

// ---- Auth & Profile ----
const EMAIL_RE = /^[^\s@<>()]{1,64}@[^\s@<>()]{1,255}\.[a-z]{2,}$/i;
const sessionUser = u => ({ username: u.username, is_admin: !!u.is_admin, first_name: u.first_name, last_name: u.last_name, affiliation: u.affiliation, email: u.email });
const getUserStmt = db.prepare(`SELECT * FROM users WHERE username=?`);

async function sendWelcomeEmail(user) {
  const link = createPasswordLink(user.username, "welcome");
  const name = user.first_name || "there";
  return sendEmail({
    to: user.email || user.username,
    subject: 'MYOText Access Approved',
    text: `Hello ${name},\n\nYour MYOText account is ready!\n\nUsername: ${user.username}\n\nChoose your password here (link expires in 7 days):\n${link}\n\nBest regards,\nMYOText Team`,
    html: `<h2>Access Approved!</h2>\n<p>Hello ${escapeHtml(name)},</p>\n<p>Your MYOText account is ready!</p>\n<p><strong>Username:</strong> ${escapeHtml(user.username)}</p>\n<p><a href="${escapeHtml(link)}">Choose your password</a> (link expires in 7 days).</p>\n<p>Best regards,<br>MYOText Team</p>`
  });
}

app.get("/api/me", (req, res) => {
  const u = req.session.user;
  res.json(u ? sessionUser(u) : null);
});

app.post("/api/auth/login", loginLimiter, loginAccountLimiter, async (req, res, next) => {
  const { username, password } = req.body;
  if (typeof username !== "string" || typeof password !== "string" || password.length > 1024) {
    return res.status(400).json({ error: "Username and password required" });
  }
  const u = getUserStmt.get(username.trim());
  // Always run a hash comparison so response time doesn't reveal whether the user exists
  const ok = await verifyPassword(password, u?.password || DUMMY_HASH);
  if (!u || !ok) return res.status(401).json({ error: "Invalid credentials" });
  if (needsRehash(u.password)) {
    db.prepare(`UPDATE users SET password=? WHERE username=?`).run(await hashPassword(password), u.username);
  }
  // New session id on login prevents session fixation
  req.session.regenerate(err => {
    if (err) return next(err);
    req.session.user = sessionUser(u);
    req.session.save(err2 => (err2 ? next(err2) : res.json({ ok: true })));
  });
});

app.post("/api/auth/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("myot.sid");
    res.json({ ok: true });
  });
});

// Request a password reset link. The response never reveals whether the account exists.
app.post("/api/auth/forgot-password", emailLimiter, async (req, res) => {
  const ident = String(req.body.email || req.body.username || "").trim();
  if (ident && ident.length <= 320) {
    const u = getUserStmt.get(ident) || db.prepare(`SELECT * FROM users WHERE email=? COLLATE NOCASE LIMIT 1`).get(ident);
    if (u && (u.email || EMAIL_RE.test(u.username))) {
      await sendPasswordResetEmail(u).catch(err => console.error("Reset email failed:", err.message));
    }
  }
  res.json({ ok: true, message: "If that account exists, a password reset link has been sent to its email address." });
});

function findValidPasswordToken(token) {
  if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
  return db.prepare(`SELECT * FROM password_tokens WHERE token_hash=? AND used_at IS NULL AND expires_at>?`).get(hashToken(token), Date.now()) || null;
}

const resetLimiter = limiter({ windowMinutes: 15, limit: 20, message: "Too many attempts. Please wait and try again." });

app.post("/api/auth/reset-password/check", resetLimiter, (req, res) => {
  const t = findValidPasswordToken(req.body.token);
  if (!t) return res.status(400).json({ error: "This link is invalid or has expired. Request a new one from the login screen." });
  res.json({ ok: true, username: t.username, purpose: t.purpose });
});

app.post("/api/auth/reset-password", resetLimiter, async (req, res) => {
  const t = findValidPasswordToken(req.body.token);
  if (!t) return res.status(400).json({ error: "This link is invalid or has expired. Request a new one from the login screen." });
  const u = getUserStmt.get(t.username);
  if (!u) return res.status(400).json({ error: "Account no longer exists." });
  const problem = validatePasswordStrength(req.body.password, { username: u.username, email: u.email });
  if (problem) return res.status(400).json({ error: problem });
  await setUserPassword(u.username, req.body.password); // also invalidates tokens + other sessions
  res.json({ ok: true, username: u.username });
});

// Submit access request (no auth required)
app.post("/api/access-request", emailLimiter, async (req, res) => {
  const first_name = String(req.body.first_name || "").trim().slice(0, 100);
  const last_name = String(req.body.last_name || "").trim().slice(0, 100);
  const affiliation = String(req.body.affiliation || "").trim().slice(0, 200);
  const email = String(req.body.email || "").trim().slice(0, 320);
  
  if (!first_name || !last_name || !email) {
    return res.status(400).json({ error: "First name, last name, and email are required" });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ error: "Please enter a valid email address" });
  }
  
  // Check if there's already a pending request for this email
  const existing = db.prepare(`SELECT * FROM access_requests WHERE email=? AND status='pending'`).get(email);
  if (existing) {
    return res.status(400).json({ error: "You already have a pending access request" });
  }
  
  // Existing account: email that address a password reset link (passwords are hashed and can't be sent)
  const existingUser = getUserStmt.get(email);
  if (existingUser) {
    await sendPasswordResetEmail(existingUser).catch(err => console.error("Reset email failed:", err.message));
    return res.json({ 
      success: true, 
      message: "An account already exists for this email. We've sent a password reset link to it." 
    });
  }
  
  const id = nanoid(10);
  const now = nowISO();
  
  db.prepare(`
    INSERT INTO access_requests (id, first_name, last_name, email, affiliation, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(id, first_name, last_name, email, affiliation, now, now);
  
  // Send email notification to admin
  await sendEmail({
    to: ADMIN_EMAIL,
    subject: 'New MYOText Access Request',
    text: `New access request received:\n\nName: ${first_name} ${last_name}\nEmail: ${email}\nAffiliation: ${affiliation || 'Not provided'}\n\nPlease log in to the system to approve or decline this request.`,
    html: `<h2>New Access Request</h2>\n<p><strong>Name:</strong> ${escapeHtml(first_name)} ${escapeHtml(last_name)}</p>\n<p><strong>Email:</strong> ${escapeHtml(email)}</p>\n<p><strong>Affiliation:</strong> ${escapeHtml(affiliation || 'Not provided')}</p>\n<p>Please log in to the system to approve or decline this request.</p>`
  });
  
  res.json({ success: true, id });
});

// Get pending access requests (admin only)
app.get("/api/access-requests", requireAdmin, (req, res) => {
  const requests = db.prepare(`
    SELECT id, first_name, last_name, email, affiliation, status, created_at
    FROM access_requests
    WHERE status='pending'
    ORDER BY created_at DESC
  `).all();
  res.json(requests);
});

// Approve access request (admin only)
app.post("/api/access-requests/:id/approve", requireAdmin, async (req, res) => {
  const request = db.prepare(`SELECT * FROM access_requests WHERE id=?`).get(req.params.id);
  if (!request) return res.status(404).json({ error: "Request not found" });
  
  if (request.status !== 'pending') {
    return res.status(400).json({ error: "Request already processed" });
  }
  
  const username = request.email;
  const now = nowISO();
  
  // Create user account; they choose their own password via an emailed link
  try {
    await createUser({ username, password: null, first_name: request.first_name, last_name: request.last_name, affiliation: request.affiliation, email: request.email });
    
    // Update request status
    db.prepare(`
      UPDATE access_requests
      SET status='approved', reviewed_by=?, reviewed_at=?, updated_at=?
      WHERE id=?
    `).run(req.session.user.username, now, now, request.id);
    
    await sendWelcomeEmail({ username, first_name: request.first_name, email: request.email });
    
    res.json({ success: true });
  } catch (err) {
    console.error('Failed to approve request:', err);
    res.status(500).json({ error: 'Failed to create user account' });
  }
});

// Decline access request (admin only)
app.post("/api/access-requests/:id/decline", requireAdmin, async (req, res) => {
  const request = db.prepare(`SELECT * FROM access_requests WHERE id=?`).get(req.params.id);
  if (!request) return res.status(404).json({ error: "Request not found" });
  
  if (request.status !== 'pending') {
    return res.status(400).json({ error: "Request already processed" });
  }
  
  const now = nowISO();
  
  // Update request status
  db.prepare(`
    UPDATE access_requests
    SET status='declined', reviewed_by=?, reviewed_at=?, updated_at=?
    WHERE id=?
  `).run(req.session.user.username, now, now, request.id);
  
  // Send decline email
  await sendEmail({
    to: request.email,
    subject: 'MYOText Access Request Update',
    text: `Hello ${request.first_name},\n\nThank you for your interest in MYOText.\n\nWe are unable to approve your access request at this time. If you would like to provide additional information about your planned usage of the tool, please reply to this email.\n\nBest regards,\nMYOText Team`,
    html: `<h2>Access Request Update</h2>\n<p>Hello ${escapeHtml(request.first_name)},</p>\n<p>Thank you for your interest in MYOText.</p>\n<p>We are unable to approve your access request at this time. If you would like to provide additional information about your planned usage of the tool, please reply to this email.</p>\n<p>Best regards,<br>MYOText Team</p>`
  });
  
  res.json({ success: true });
});

// Create user endpoint (admin only). Leave password blank to email the user a set-password link.
app.post("/api/admin/users", requireAdmin, async (req, res) => {
  const { username, password, first_name, last_name, affiliation, email, is_admin } = req.body;
  
  if (!username) {
    return res.status(400).json({ error: "Username required" });
  }
  if (!password && !email && !EMAIL_RE.test(username)) {
    return res.status(400).json({ error: "Provide a password, or an email address to send a set-password link to" });
  }
  
  try {
    // Check if user already exists
    const existing = db.prepare(`SELECT username FROM users WHERE username=?`).get(username);
    if (existing) {
      return res.status(400).json({ error: "Username already exists" });
    }
    
    const user = { username, password: password || null, first_name: first_name || '', last_name: last_name || '', affiliation: affiliation || '', email: email || '', is_admin: !!is_admin };
    await createUser(user);
    if (!password) await sendWelcomeEmail(user);
    
    res.json({ ok: true, message: password ? "User created successfully" : "User created; a set-password link was emailed to them" });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error("Error creating user:", err);
    res.status(500).json({ error: "Failed to create user" });
  }
});

// Bulk upload users from CSV (admin only). Rows without a password get a set-password email.
app.post("/api/admin/users/bulk", requireAdmin, upload.single('csvFile'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No CSV file uploaded" });
  }
  
  try {
    const csvContent = fs.readFileSync(req.file.path, 'utf-8');
    const lines = csvContent.split('\n').map(l => l.trim()).filter(Boolean);
    
    if (lines.length < 2) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: "CSV file must contain a header row and at least one data row" });
    }
    
    // Parse header
    const header = lines[0].split(',').map(h => h.trim().toLowerCase());
    const requiredFields = ['username'];
    const missingFields = requiredFields.filter(f => !header.includes(f));
    
    if (missingFields.length > 0) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: `Missing required columns: ${missingFields.join(', ')}` });
    }
    
    const results = { created: 0, skipped: 0, errors: [] };
    
    // Process each data row
    for (let i = 1; i < lines.length; i++) {
      const values = lines[i].split(',').map(v => v.trim());
      const row = {};
      
      header.forEach((field, idx) => {
        row[field] = values[idx] || '';
      });
      
      // Validate required fields
      if (!row.username) {
        results.errors.push(`Row ${i + 1}: Missing username`);
        results.skipped++;
        continue;
      }
      if (!row.password && !row.email && !EMAIL_RE.test(row.username)) {
        results.errors.push(`Row ${i + 1}: Needs a password, or an email to send a set-password link to`);
        results.skipped++;
        continue;
      }
      
      try {
        // Check if user already exists
        const existing = db.prepare(`SELECT username FROM users WHERE username=?`).get(row.username);
        if (existing) {
          results.errors.push(`Row ${i + 1}: Username '${row.username}' already exists`);
          results.skipped++;
          continue;
        }
        
        const user = {
          username: row.username,
          password: row.password || null,
          first_name: row.first_name || '',
          last_name: row.last_name || '',
          affiliation: row.affiliation || '',
          email: row.email || '',
          is_admin: row.is_admin === '1' || row.is_admin?.toLowerCase() === 'true'
        };
        await createUser(user);
        if (!row.password) await sendWelcomeEmail(user);
        
        results.created++;
      } catch (err) {
        if (err.status !== 400) console.error(`Error creating user from row ${i + 1}:`, err);
        results.errors.push(`Row ${i + 1}: ${err.message}`);
        results.skipped++;
      }
    }
    
    // Clean up uploaded file
    fs.unlinkSync(req.file.path);
    
    res.json({
      ok: true,
      message: `Bulk upload complete: ${results.created} created, ${results.skipped} skipped`,
      results
    });
  } catch (err) {
    console.error("Error processing CSV:", err);
    if (req.file?.path) fs.rmSync(req.file.path, { force: true });
    res.status(500).json({ error: "Failed to process CSV file" });
  }
});

app.get("/api/profile", requireAuth, (req, res) => {
  const u = db.prepare(`SELECT username,first_name,last_name,affiliation,email,is_admin FROM users WHERE username=?`).get(req.session.user.username);
  res.json(u);
});

app.put("/api/profile", requireAuth, async (req, res) => {
  const user = req.session.user;
  const current = getUserStmt.get(user.username);
  if (!current) return res.status(401).json({ error: "Not logged in" });
  const { first_name, last_name, affiliation, current_password, new_password } = req.body;

  if (new_password) {
    if (!(await verifyPassword(String(current_password || ""), current.password))) {
      return res.status(400).json({ error: "Current password is incorrect" });
    }
    const problem = validatePasswordStrength(new_password, { username: current.username, email: current.email });
    if (problem) return res.status(400).json({ error: problem });
    await setUserPassword(current.username, new_password, { keepSessionId: req.sessionID });
  }

  const clip = (v, fallback, max) => (v == null ? fallback : String(v).trim().slice(0, max));
  db.prepare("UPDATE users SET first_name=?, last_name=?, affiliation=?, updated_at=? WHERE username=?")
    .run(clip(first_name, current.first_name, 100), clip(last_name, current.last_name, 100), clip(affiliation, current.affiliation, 200), nowISO(), user.username);
  req.session.user = sessionUser(getUserStmt.get(user.username));
  res.json({ success: true, passwordChanged: !!new_password });
});

// Create item (url, wikipedia, heading, image)
app.post("/api/projects/:id/items", requireAuth, heavyLimiter, async (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const items = getItems.all(p.id);
  const position = items.length ? (items[items.length - 1].position + 1) : 1;
  const id = nanoid(10);
  const type = (req.body.type || "").toLowerCase();
  let title = (req.body.title || "").trim() || (type === "heading" ? "Chapter" : "Untitled");
  let source_url = null;
  let cached_content = null;
  let initOptions = (req.body.options && typeof req.body.options === "object") ? req.body.options : {};
  let warnings = [];
  
  if (type === "titlepage") {
    title = req.body.title?.trim() || "";
    // Subtitle is already in initOptions from req.body.options
    if (!initOptions.subtitle) {
      initOptions.subtitle = "";
    }
    // source_url stays null
  } else if (["url", "wikipedia", "image"].includes(type)) {
    const rawUrl = typeof req.body.url === "string" ? req.body.url : null;
    source_url = rawUrl ? normalizeUrlMaybe(rawUrl.trim()) : null;
    if (!source_url) return res.status(400).json({ error: "A URL is required" });
    try { fetcher.assertFetchableUrl(source_url); } catch (err) { return res.status(400).json({ error: err.message }); }
    
    if (type === "url") {
      if (req.body.cacheContent) {
        // Cache website content if requested (but not for Wikipedia)
        try {
          ({ content: cached_content, warnings } = await cacheUrlContent(source_url));
        } catch (err) {
          console.warn(`Failed to cache content for ${source_url}:`, err.message);
          // Continue without cached content
          warnings = [`Content could not be saved: ${err.message}`];
        }
      } else {
        // Let the user know up front if the site asks bots not to fetch this page
        const verdict = await fetcher.checkRobots(source_url).catch(() => null);
        if (verdict && !verdict.allowed) warnings = [verdict.reason];
      }
    }
  }
  
  if (!["url","wikipedia","heading","image","titlepage"].includes(type)) return res.status(400).json({ error: "Invalid type" });
  insertItem.run({ id, project_id: p.id, position, type, title, source_url, local_path: null, options: JSON.stringify(initOptions), cached_content, now: nowISO() });
  res.json({ id, type, title, source_url, position, cached_content: cached_content ? true : false, warnings });
});

// Upload item (docx, pdf, image) — store only filename in DB
app.post("/api/projects/:id/items/upload", requireAuth, upload.single("file"), (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const file = req.file;
  if (!file) return res.status(400).json({ error: "No file" });
  const mimetype = file.mimetype;
  let type = null;
  if (mimetype === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") type = "docx";
  else if (mimetype === "application/pdf") type = "pdf";
  else if (mimetype.startsWith("image/")) type = "image";
  else return res.status(400).json({ error: "Only DOCX, PDF, or image files supported" });
  const title = (req.body.title || path.parse(file.originalname).name).trim();
  const items = getItems.all(p.id);
  const position = items.length ? (items[items.length - 1].position + 1) : 1;
  const id = nanoid(10);
  let initOptions = {};
  if (typeof req.body.options === "string") initOptions = safeParseJSON(req.body.options, {});
  else if (req.body.options && typeof req.body.options === "object") initOptions = req.body.options;
  insertItem.run({ id, project_id: p.id, position, type, title, source_url: null, local_path: file.filename, options: JSON.stringify(initOptions), cached_content: null, now: nowISO() });
  res.json({ id, type, title, position, filename: file.filename });
});

// Reorder items in a project
app.put("/api/projects/:id/items/reorder", requireAuth, (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const order = req.body.order; // [{id, position}, ...]
  if (!Array.isArray(order)) return res.status(400).json({ error: "Bad payload" });
  const projectItemIds = new Set(getItems.all(p.id).map(i => i.id));
  const hasInvalidItem = order.some(r => !projectItemIds.has(r.id));
  if (hasInvalidItem) return res.status(400).json({ error: "Order contains invalid item ids" });
  const tx = db.transaction((rows) => {
    rows.forEach(r => updateItemPositions.run(r.position, r.id));
  });
  tx(order);
  res.json({ ok: true });
});

// Update item in a project (PATCH)
app.patch("/api/projects/:id/items/:itemId", requireAuth, express.json(), (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const itemId = req.params.itemId;
  const item = getItemById.get(itemId, p.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  
  const { title, source_url, options } = req.body;
  const updates = {};
  
  if (title !== undefined) updates.title = String(title).slice(0, 500);
  if (source_url !== undefined) {
    if (source_url === null || source_url === "") {
      updates.source_url = null;
    } else {
      const normalized = normalizeUrlMaybe(String(source_url).trim());
      try { fetcher.assertFetchableUrl(normalized); } catch (err) { return res.status(400).json({ error: err.message }); }
      updates.source_url = normalized;
    }
  }
  if (options !== undefined) {
    // Merge options with existing options
    let currentOptions = {};
    if (item.options_json) {
      try {
        currentOptions = JSON.parse(item.options_json);
      } catch (e) {
        currentOptions = {};
      }
    }
    updates.options_json = JSON.stringify({ ...currentOptions, ...options });
  }
  
  // Build dynamic UPDATE query
  const fields = Object.keys(updates);
  if (fields.length === 0) {
    return res.status(400).json({ error: "No valid fields to update" });
  }
  
  const setClause = fields.map(f => `${f} = ?`).join(', ');
  const values = fields.map(f => updates[f]);
  values.push(itemId); // for WHERE clause
  
  const stmt = db.prepare(`UPDATE items SET ${setClause} WHERE id = ?`);
  stmt.run(...values);
  
  res.json({ ok: true });
});

// Delete item in a project
app.delete("/api/projects/:id/items/:itemId", requireAuth, (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const itemId = req.params.itemId;
  const item = getItemById.get(itemId, p.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  deleteItem.run(itemId);
  res.json({ ok: true });
});

// Toggle caching for a URL item
app.post("/api/projects/:id/items/:itemId/cache", requireAuth, heavyLimiter, async (req, res) => {
  const p = getEditableProjectOrDeny(req, res);
  if (!p) return;
  const item = getItemById.get(req.params.itemId, p.id);
  if (!item) return res.status(404).json({ error: "Item not found" });
  if (item.type !== "url") return res.status(400).json({ error: "Only URL items can be cached" });
  
  const { cache } = req.body;
  let cached_content = item.cached_content;
  let warnings = [];
  
  if (cache && !cached_content && item.source_url) {
    // Cache the content
    try {
      ({ content: cached_content, warnings } = await cacheUrlContent(item.source_url));
    } catch (err) {
      console.error(`Failed to cache content for ${item.source_url}:`, err.message);
      return res.status(err.status || 502).json({ error: `Failed to cache content: ${err.message}` });
    }
  } else if (!cache) {
    // Remove cache
    cached_content = null;
  }
  
  db.prepare(`UPDATE items SET cached_content = ?, updated_at = ? WHERE id = ?`)
    .run(cached_content, nowISO(), item.id);
  
  res.json({ ok: true, cached: cached_content ? true : false, warnings });
});

// SSE stream of progress
app.get("/api/progress/:id", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  const id = req.params.id;
  const send = () => {
    const { output, filename, updatedAt, ...st } = PROGRESS.get(id) || { step: 0, total: 1, message: "Starting..." };
    if (output) {
      st.downloadUrl = `/api/exports/${encodeURIComponent(id)}/download`;
      st.filename = filename;
    }
    res.write(`data: ${JSON.stringify(st)}\n\n`);
    if (st.done || st.error) clearInterval(t);
  };
  const t = setInterval(send, 300);
  send();
  req.on("close", () => clearInterval(t));
});

// Download a finished export. The job id is an unguessable capability token; the file path
// never leaves the server (the old ?path= endpoint allowed reading any file on disk).
app.get("/api/exports/:jobId/download", (req, res) => {
  const job = PROGRESS.get(req.params.jobId);
  const file = job?.output;
  if (!file || path.dirname(path.resolve(file)) !== path.resolve(EXPORTS_DIR) || !fs.existsSync(file)) {
    return res.status(404).json({ error: "Export not found or expired. Please export again." });
  }
  res.download(file, job.filename);
});

const EXPORT_FORMATS = new Set(["pdf", "epub", "markdown"]);
const MAX_CONCURRENT_EXPORTS = Number(process.env.MAX_CONCURRENT_EXPORTS || 3);
let runningExports = 0;

app.post("/api/projects/:id/export", heavyLimiter, async (req, res) => {
  const p = getProject.get(req.params.id);
  if (!p) return res.status(404).json({ error: "Project not found" });
  const format = req.body.format; // 'pdf' | 'epub' | 'markdown'
  if (!EXPORT_FORMATS.has(format)) return res.status(400).json({ error: "Unsupported export format" });
  if (runningExports >= MAX_CONCURRENT_EXPORTS) {
    return res.status(503).json({ error: "The server is busy with other exports. Please try again in a minute." });
  }
  const rawItems = getItems.all(p.id);
  // Parse options JSON for each item
  const items = rawItems.map(i => ({ ...i, options: safeParseJSON(i.options_json, {}) }));
  const options = { showPageNumbers: req.body.showPageNumbers !== false, includeToc: req.body.includeToc !== false };
  const jobId = nanoid(21);
  setProgress(jobId, { step: 0, total: 1, message: "Starting export...", done: false });
  res.json({ jobId });
  // Run export in background
  runningExports++;
  (async () => {
    try {
      const result = await exportProject(format, p, items, options, (progress) => {
        setProgress(jobId, { ...progress, done: false });
      });
      
      setProgress(jobId, { 
        step: 1, 
        total: 1, 
        message: "Done", 
        done: true, 
        output: result.path,
        filename: result.filename,
        failedPages: result.failedPages,
        warnings: result.warnings
      });
    } catch (err) {
      console.error(`Export ${jobId} failed:`, err);
      setProgress(jobId, { step: 1, total: 1, message: "Error", done: true, error: err.message });
    } finally {
      runningExports--;
    }
  })();
});

// ---- error handler (keep API responses JSON) ----
// If a route throws and doesn't catch, Express defaults to an HTML error page.
// The client expects JSON/text, so normalize errors for /api/*.
app.use(async (err, req, res, _next) => {
  console.error("Unhandled route error:", err);
  
  // Send alert for 500 errors
  if (err && (!err.status || err.status >= 500)) {
    await sendMonitoringAlert(
      'Server Error in Route Handler',
      `Route: ${req.method} ${req.path}\nError: ${err.message}\n\nStack:\n${err.stack}`,
      'error'
    ).catch(e => console.error('Failed to send error alert:', e));
  }
  
  // Multer limit errors (file too large, too many files) are client errors
  if (err instanceof multer.MulterError) err.status = 400;
  const wantsJson = req.path?.startsWith("/api/") || req.headers.accept?.includes("application/json");
  if (wantsJson) {
    const status = (typeof err?.status === "number" && err.status >= 400 && err.status < 600) ? err.status : 500;
    // Don't leak internals (SQL, file paths) to clients in production
    const message = status >= 500 && IS_PROD ? "Internal Server Error" : (err?.message || "Internal Server Error");
    return res.status(status).json({ error: message });
  }
  res.status(500).send("Internal Server Error");
});

// ---- System Health Monitoring ----
function getSystemHealth() {
  const used = process.memoryUsage();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMemPct = ((totalMem - freeMem) / totalMem * 100).toFixed(1);
  
  return {
    memory: {
      heapUsed: Math.round(used.heapUsed / 1024 / 1024),
      heapTotal: Math.round(used.heapTotal / 1024 / 1024),
      rss: Math.round(used.rss / 1024 / 1024),
      systemUsed: usedMemPct
    },
    uptime: Math.round(process.uptime()),
    pid: process.pid
  };
}

async function checkSystemHealth() {
  try {
    const health = getSystemHealth();
    
    // Check memory usage
    if (health.memory.systemUsed > 90) {
      await sendMonitoringAlert(
        'High Memory Usage',
        `System memory usage is ${health.memory.systemUsed}%\nHeap: ${health.memory.heapUsed}MB / ${health.memory.heapTotal}MB\nRSS: ${health.memory.rss}MB`,
        'warning'
      );
    }
    
    // Check temp directory buildup
    if (fs.existsSync(TMP_DIR)) {
      const tempDirs = fs.readdirSync(TMP_DIR).filter(d => d.startsWith('build-') || d.startsWith('cache-'));
      if (tempDirs.length > 50) {
        await sendMonitoringAlert(
          'Excessive Temp Directories',
          `${tempDirs.length} temporary directories found in ${TMP_DIR}.\nThis may indicate cleanup is not working properly.`,
          'warning'
        );
      }
    }
    
    // Check disk space (spawn already imported at top)
    const df = spawn('df', ['-h', DATA_DIR]);
    let output = '';
    df.stdout.on('data', data => output += data);
    df.on('close', async () => {
      const lines = output.split('\n');
      if (lines.length > 1) {
        const parts = lines[1].split(/\s+/);
        const usePercent = parseInt(parts[4]);
        if (usePercent > 90) {
          await sendMonitoringAlert(
            'Low Disk Space',
            `Disk usage is ${usePercent}% on ${DATA_DIR}\n\n${output}`,
            'warning'
          );
        }
      }
    });
    
  } catch (err) {
    console.error('Health check failed:', err.message);
  }
}

// Run health check every 15 minutes
setInterval(checkSystemHealth, 15 * 60 * 1000);

// ---- periodic cleanup: finished export jobs (1h) and export files (24h) ----
function cleanupExports() {
  const hourAgo = Date.now() - 60 * 60 * 1000;
  for (const [id, job] of PROGRESS) {
    if (job.done && (job.updatedAt || 0) < hourAgo) PROGRESS.delete(id);
  }
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const f of fs.readdirSync(EXPORTS_DIR)) {
      const fp = path.join(EXPORTS_DIR, f);
      try { if (fs.statSync(fp).mtimeMs < dayAgo) fs.rmSync(fp, { force: true }); } catch {}
    }
  } catch (err) {
    console.warn('⚠ Failed to cleanup exports:', err.message);
  }
}
setInterval(cleanupExports, 10 * 60 * 1000).unref();

// ---- listen ----
app.listen(PORT, async () => {
  console.log(`MYOTextbook listening on http://localhost:${PORT}\nDATA_DIR: ${DATA_DIR}\nUPLOADS_DIR: ${UPLOADS_DIR}\nEXPORTS_DIR: ${EXPORTS_DIR}\nTMP_DIR: ${TMP_DIR}`);
  
  // Send startup notification
  const health = getSystemHealth();
  if (mgClient) {
    await sendMonitoringAlert(
      'Server Started',
      `MYOTextbook server started successfully.\n\nMemory: ${health.memory.heapUsed}MB heap, ${health.memory.rss}MB RSS\nSystem Memory: ${health.memory.systemUsed}% used\nPort: ${PORT}`,
      'info'
    ).catch(err => console.log('Startup notification failed:', err.message));
  }
  
  // Run initial health check after 30 seconds
  setTimeout(checkSystemHealth, 30000);
});