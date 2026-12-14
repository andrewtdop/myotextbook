// ---- SQLite-backed express-session store ----
// Replaces the default MemoryStore (which leaks memory and logs everyone out on restart)
// using the app's existing better-sqlite3 database.
import session from "express-session";

export class SqliteSessionStore extends session.Store {
  constructor(db, { defaultTtlMs = 24 * 60 * 60 * 1000, pruneIntervalMs = 15 * 60 * 1000 } = {}) {
    super();
    this.defaultTtlMs = defaultTtlMs;
    db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        sid TEXT PRIMARY KEY,
        sess TEXT NOT NULL,
        username TEXT,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
      CREATE INDEX IF NOT EXISTS sessions_username ON sessions(username);
    `);
    this.stmts = {
      get: db.prepare(`SELECT sess FROM sessions WHERE sid=? AND expires>?`),
      set: db.prepare(`INSERT INTO sessions (sid,sess,username,expires) VALUES (?,?,?,?)
                       ON CONFLICT(sid) DO UPDATE SET sess=excluded.sess, username=excluded.username, expires=excluded.expires`),
      touch: db.prepare(`UPDATE sessions SET expires=? WHERE sid=?`),
      destroy: db.prepare(`DELETE FROM sessions WHERE sid=?`),
      destroyUser: db.prepare(`DELETE FROM sessions WHERE username=? AND sid IS NOT ?`),
      prune: db.prepare(`DELETE FROM sessions WHERE expires<=?`)
    };
    this.pruneTimer = setInterval(() => this.stmts.prune.run(Date.now()), pruneIntervalMs);
    this.pruneTimer.unref();
  }

  #expiry(sess) {
    const e = sess?.cookie?.expires;
    return e ? new Date(e).getTime() : Date.now() + this.defaultTtlMs;
  }

  get(sid, cb) {
    try {
      const row = this.stmts.get.get(sid, Date.now());
      cb(null, row ? JSON.parse(row.sess) : null);
    } catch (err) { cb(err); }
  }

  set(sid, sess, cb = () => {}) {
    try {
      this.stmts.set.run(sid, JSON.stringify(sess), sess?.user?.username || null, this.#expiry(sess));
      cb(null);
    } catch (err) { cb(err); }
  }

  touch(sid, sess, cb = () => {}) {
    try {
      this.stmts.touch.run(this.#expiry(sess), sid);
      cb(null);
    } catch (err) { cb(err); }
  }

  destroy(sid, cb = () => {}) {
    try {
      this.stmts.destroy.run(sid);
      cb(null);
    } catch (err) { cb(err); }
  }

  // Log a user out everywhere (e.g. after a password change), optionally keeping one session.
  destroyUserSessions(username, exceptSid = null) {
    this.stmts.destroyUser.run(username, exceptSid);
  }
}
