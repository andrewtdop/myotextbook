// ---- password hashing & tokens ----
// scrypt (built into Node, no native add-on) with OWASP-recommended cost parameters.
// Stored format: scrypt$<N>$<r>$<p>$<salt b64>$<hash b64>
import { scrypt, randomBytes, timingSafeEqual, createHash } from "node:crypto";

const N = 2 ** 15, R = 8, P = 3, KEYLEN = 64;
const MAXMEM = 128 * N * R * 2;

export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 256;

function scryptAsync(password, salt, keylen, opts) {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));
}

export function isPasswordHash(stored) {
  return typeof stored === "string" && stored.startsWith("scrypt$");
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(String(password).normalize("NFKC"), salt, KEYLEN, { N, r: R, p: P, maxmem: MAXMEM });
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password, stored) {
  if (!isPasswordHash(stored) || typeof password !== "string") return false;
  const [, n, r, p, saltB64, hashB64] = stored.split("$");
  const expected = Buffer.from(hashB64, "base64");
  const key = await scryptAsync(password.normalize("NFKC"), Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(n), r: Number(r), p: Number(p), maxmem: 128 * Number(n) * Number(r) * 2
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export function needsRehash(stored) {
  if (!isPasswordHash(stored)) return true;
  const [, n, r, p] = stored.split("$");
  return Number(n) !== N || Number(r) !== R || Number(p) !== P;
}

// A real hash of a random secret: verifying against it costs the same as a real account,
// so login timing doesn't reveal whether a username exists.
export const DUMMY_HASH = await hashPassword(randomBytes(32).toString("hex"));

// NIST SP 800-63B style: length over composition rules, plus a deny-list of obvious choices.
const COMMON_PASSWORDS = new Set([
  "password", "password1", "password123", "p@ssword", "p@ssw0rd", "passw0rd", "123456789012",
  "qwertyuiop", "qwerty123456", "letmein", "iloveyou", "welcome", "welcome123", "admin", "administrator",
  "changeme", "textbook", "myotext", "myotextbook", "abcdefghijkl", "111111111111", "000000000000"
]);

export function validatePasswordStrength(password, { username = "", email = "" } = {}) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN_LENGTH) {
    return `Password must be at least ${PASSWORD_MIN_LENGTH} characters long.`;
  }
  if (password.length > PASSWORD_MAX_LENGTH) {
    return `Password must be at most ${PASSWORD_MAX_LENGTH} characters long.`;
  }
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower) || /^(.)\1+$/.test(password)) {
    return "That password is too common. Please choose something less predictable.";
  }
  for (const ident of [username, email, email.split("@")[0]]) {
    if (ident && ident.length >= 4 && lower.includes(ident.toLowerCase())) {
      return "Password must not contain your username or email address.";
    }
  }
  return null;
}

// Opaque single-use tokens (password reset / set-password links). Only the SHA-256 is stored.
export function generateToken() {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}
