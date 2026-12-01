const dns = require("dns").promises;
const net = require("net");

function isPrivateIp(address) {
  const ip = String(address || "").replace(/^\[|\]$/g, "");
  const version = net.isIP(ip);

  if (version === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0 || a === 10 || a === 127) {return true;}
    if (a === 169 && b === 254) {return true;}
    if (a === 172 && b >= 16 && b <= 31) {return true;}
    if (a === 192 && b === 168) {return true;}
    if (a === 100 && b >= 64 && b <= 127) {return true;}
    if (a === 198 && (b === 18 || b === 19)) {return true;}
    if (a >= 224) {return true;}
    return false;
  }

  if (version === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") {return true;}
    if (lower.startsWith("fc") || lower.startsWith("fd")) {return true;}
    if (lower.startsWith("fe8") || lower.startsWith("fe9") ||
        lower.startsWith("fea") || lower.startsWith("feb")) {return true;}
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) {return isPrivateIp(mapped[1]);}
    return false;
  }

  return true;
}

async function assertSafeExternalUrl(value, label = "URL") {
  let url;
  try {
    url = new URL(String(value || ""));
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not contain credentials`);
  }

  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host) {throw new Error(`${label} must include a host`);}

  const allowPrivate = process.env.ALLOW_PRIVATE_WEBHOOKS === "true" &&
    process.env.NODE_ENV !== "production";

  if (net.isIP(host)) {
    if (!allowPrivate && isPrivateIp(host)) {
      throw new Error(`${label} must not point to a private or local address`);
    }
    return url;
  }

  let addresses;
  try {
    addresses = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`${label} host could not be resolved`);
  }
  if (!addresses.length) {
    throw new Error(`${label} host could not be resolved`);
  }
  if (!allowPrivate && addresses.some((entry) => isPrivateIp(entry.address))) {
    throw new Error(`${label} must not resolve to a private or local address`);
  }
  return url;
}

module.exports = { assertSafeExternalUrl, isPrivateIp };
