const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const PaystackService = require("./paystackService");

const service = new PaystackService({ secret_key: "test-paystack-secret" });

test("Paystack webhook signature is verified against raw bytes", () => {
  const raw = Buffer.from('{"event":"charge.success"}');
  const signature = crypto
    .createHmac("sha512", "test-paystack-secret")
    .update(raw)
    .digest("hex");

  assert.equal(service.verifyWebhookSignature(raw, signature), true);
  assert.equal(service.verifyWebhookSignature(Buffer.from('{"event":"x"}'), signature), false);
});

test("Paystack webhook signature is required", () => {
  const raw = Buffer.from("{}");
  assert.equal(service.verifyWebhookSignature(raw, undefined), false);
  assert.equal(service.verifyWebhookSignature(undefined, "abc"), false);
});
