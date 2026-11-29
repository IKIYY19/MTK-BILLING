const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { authenticate, JWT_SECRET } = require("./auth");

function createReq(token) {
  return { headers: { authorization: `Bearer ${token}` }, ip: "127.0.0.1" };
}

function createRes() {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

test("2FA challenge token is rejected by authenticate", async () => {
  const token = jwt.sign({ id: "user-1", step: "2fa" }, JWT_SECRET, {
    expiresIn: "5m",
  });
  const req = createReq(token);
  const res = createRes();
  let nextCalled = false;

  await authenticate(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 403);
  assert.equal(req.user, undefined);
});

test("full access token is accepted by authenticate", async () => {
  const token = jwt.sign(
    { id: "user-1", role: "admin", tenant_id: "tenant-1" },
    JWT_SECRET,
    { expiresIn: "5m" },
  );
  const req = createReq(token);
  const res = createRes();
  let nextCalled = false;

  await authenticate(req, res, () => {
    nextCalled = true;
  });

  assert.equal(nextCalled, true);
  assert.equal(res.statusCode, 200);
  assert.equal(req.user.role, "admin");
  assert.equal(req.tenantId, "tenant-1");
  assert.equal(req.isSuperAdmin, false);
});
