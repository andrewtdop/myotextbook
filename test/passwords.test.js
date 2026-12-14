import { test } from "node:test";
import assert from "node:assert/strict";
import {
  hashPassword, verifyPassword, needsRehash, isPasswordHash,
  validatePasswordStrength, generateToken, hashToken
} from "../lib/passwords.js";

test("hash and verify round-trip", async () => {
  const h = await hashPassword("correct horse battery staple");
  assert.ok(isPasswordHash(h));
  assert.equal(needsRehash(h), false);
  assert.equal(await verifyPassword("correct horse battery staple", h), true);
  assert.equal(await verifyPassword("correct horse battery stapl", h), false);
});

test("same password gets a different salt each time", async () => {
  assert.notEqual(await hashPassword("same password here"), await hashPassword("same password here"));
});

test("plaintext values are never accepted as hashes", async () => {
  assert.equal(isPasswordHash("P@ssword"), false);
  assert.equal(await verifyPassword("P@ssword", "P@ssword"), false);
  assert.equal(needsRehash("P@ssword"), true);
});

test("password policy", () => {
  assert.match(validatePasswordStrength("short"), /at least 12/);
  assert.match(validatePasswordStrength("123456789012"), /too common/);
  assert.match(validatePasswordStrength("aaaaaaaaaaaa"), /too common/);
  assert.match(validatePasswordStrength("jsmith-is-great", { username: "jsmith" }), /username/);
  assert.equal(validatePasswordStrength("violet tractor museum"), null);
});

test("tokens are random and stored only as hashes", () => {
  const a = generateToken(), b = generateToken();
  assert.notEqual(a, b);
  assert.ok(a.length >= 40);
  assert.match(hashToken(a), /^[0-9a-f]{64}$/);
  assert.equal(hashToken(a), hashToken(a));
});
