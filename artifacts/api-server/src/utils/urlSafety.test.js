const test = require("node:test");
const assert = require("node:assert/strict");
const { isPrivateIp } = require("./urlSafety");

test("private and special-use IPv4 addresses are rejected", () => {
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
  ]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
});

test("public IPv4 addresses are allowed", () => {
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34"]) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test("loopback, unique-local, and IPv4-mapped IPv6 are rejected", () => {
  for (const ip of ["::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
});
