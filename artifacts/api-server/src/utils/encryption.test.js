const test = require("node:test");
const assert = require("node:assert/strict");
const {
  encrypt,
  decrypt,
  encryptObject,
  decryptObject,
} = require("./encryption");

test("encrypt and decrypt round trip", () => {
  const value = "a sensitive router credential";
  const encrypted = encrypt(value);
  assert.ok(encrypted);
  assert.notEqual(encrypted, value);
  assert.equal(decrypt(encrypted), value);
});

test("encrypt returns null for empty input", () => {
  assert.equal(encrypt(""), null);
  assert.equal(decrypt(""), null);
  assert.equal(decrypt("not-a-ciphertext"), null);
});

test("decrypt rejects tampered ciphertext", () => {
  const encrypted = encrypt("secret");
  const parts = encrypted.split(":");
  parts[2] = `${parts[2][0] === "0" ? "1" : "0"}${parts[2].slice(1)}`;
  assert.equal(decrypt(parts.join(":")), null);
});

test("encryptObject and decryptObject preserve non-string values", () => {
  const input = { username: "admin", port: 8728, empty: "" };
  const encrypted = encryptObject(input);
  assert.notEqual(encrypted.username, input.username);
  assert.equal(encrypted.port, input.port);
  assert.equal(encrypted.empty, input.empty);
  assert.deepEqual(decryptObject(encrypted), input);
});
