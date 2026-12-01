const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { resolveTenant, DEFAULT_TENANT_ID } = require("./tenantContext");
const { JWT_SECRET } = require("./auth");
const { SYSTEM_TENANT_ID } = require("../db/tenantScope");

function req(token, tenantId) {
  return {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    tenantId,
  };
}

test("verified super-admin token keeps system context", () => {
  const token = jwt.sign({ id: "u1", role: "admin" }, JWT_SECRET, { expiresIn: "5m" });
  assert.equal(resolveTenant(req(token)), SYSTEM_TENANT_ID);
});

test("verified tenant token resolves its own tenant", () => {
  const token = jwt.sign({ id: "u1", role: "admin", tenant_id: "tenant-a" }, JWT_SECRET, { expiresIn: "5m" });
  assert.equal(resolveTenant(req(token)), "tenant-a");
});

test("invalid Bearer header never escalates to system context", () => {
  assert.equal(resolveTenant(req("garbage", "tenant-a")), "tenant-a");
  assert.equal(resolveTenant(req("garbage")), DEFAULT_TENANT_ID);
});

test("2FA challenge token never escalates to system context", () => {
  const token = jwt.sign({ id: "u1", step: "2fa" }, JWT_SECRET, { expiresIn: "5m" });
  assert.equal(resolveTenant(req(token, "tenant-a")), "tenant-a");
  assert.equal(resolveTenant(req(token)), DEFAULT_TENANT_ID);
});
