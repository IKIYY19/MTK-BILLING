const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  isDefaultSecret,
  generateSecret,
  validateSecrets,
} = require("./security");

test("isDefaultSecret rejects empty and placeholder values", () => {
  assert.equal(isDefaultSecret(""), true);
  assert.equal(isDefaultSecret(undefined), true);
  assert.equal(isDefaultSecret("change-me"), true);
  assert.equal(isDefaultSecret("MyPassword123"), true);
});

test("isDefaultSecret accepts a strong random secret", () => {
  assert.equal(isDefaultSecret(crypto.randomBytes(32).toString("hex")), false);
});

test("generateSecret returns hex of the requested byte length", () => {
  const secret = generateSecret(16);
  assert.equal(secret.length, 32);
  assert.match(secret, /^[0-9a-f]{32}$/);
});

test("validateSecrets fills missing dev secrets", () => {
  const previousEnv = process.env.NODE_ENV;
  const previousJwt = process.env.JWT_SECRET;
  const previousKey = process.env.ENCRYPTION_KEY;
  process.env.NODE_ENV = "development";
  delete process.env.JWT_SECRET;
  delete process.env.ENCRYPTION_KEY;

  try {
    assert.equal(validateSecrets(), true);
    assert.ok(process.env.JWT_SECRET);
    assert.ok(process.env.ENCRYPTION_KEY);
  } finally {
    process.env.NODE_ENV = previousEnv;
    if (previousJwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwt;
    if (previousKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previousKey;
  }
});
