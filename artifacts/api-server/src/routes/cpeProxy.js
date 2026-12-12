/**
 * Authenticated reverse proxy for the on-site CPE router web UI.
 *
 * The Linksys router is reachable only from the billing host via the
 * MikroTik DNAT (192.168.100.25:8080 -> 172.31.255.253:8080). This proxy
 * exposes it at /cpe on the public billing domain, gated by the normal
 * tenant login: the bootstrap page reads the JWT from localStorage and
 * exchanges it for an HttpOnly cookie scoped to /cpe.
 */

const http = require("http");
const jwt = require("jsonwebtoken");
const express = require("express");

const router = express.Router();

const TARGET = process.env.CPE_PROXY_TARGET || "http://192.168.100.25:8080";
const BASE = "/cpe";
const COOKIE = "cpe_session";
const MAX_AGE = Number(process.env.SESSION_IDLE_MS || 30 * 60 * 1000);

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) {continue;}
    try {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      // ignore malformed cookie values
    }
  }
  return out;
}

function verifyToken(token) {
  if (!process.env.JWT_SECRET) {throw new Error("JWT secret unavailable");}
  return jwt.verify(token, process.env.JWT_SECRET);
}

function bootstrapPage() {
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Opening CPE console…</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  body{background:#0b1120;color:#cbd5e1;font:14px system-ui,sans-serif;display:flex;
       align-items:center;justify-content:center;height:100vh;margin:0}
  .box{text-align:center}.spin{width:28px;height:28px;border:3px solid #334155;
       border-top-color:#22d3ee;border-radius:50%;animation:s 1s linear infinite;margin:0 auto 14px}
  @keyframes s{to{transform:rotate(360deg)}}
</style></head><body><div class="box"><div class="spin"></div>
<p>Opening CPE console…</p></div>
<script>
(function(){
  var token = localStorage.getItem('auth_token');
  if (!token) { location.replace('/login'); return; }
  location.replace('/cpe/?token=' + encodeURIComponent(token));
})();
</script></body></html>`;
}

function sendUnauthorized(res) {
  res.status(401).type("html").send(bootstrapPage());
}

// Bootstrap / token exchange.
router.get("/", (req, res, next) => {
  const queryToken = req.query && req.query.token;
  if (queryToken) {
    try {
      verifyToken(String(queryToken));
    } catch {
      return res.status(401).json({ error: "Invalid or expired session" });
    }
    res.cookie(COOKIE, String(queryToken), {
      httpOnly: true,
      sameSite: "lax",
      path: BASE,
      maxAge: MAX_AGE,
      secure: req.secure || req.headers["x-forwarded-proto"] === "https",
    });
    return res.redirect(302, BASE + "/");
  }

  const cookieToken = parseCookies(req)[COOKIE];
  if (!cookieToken) {return res.type("html").send(bootstrapPage());}
  try {
    req.cpeUser = verifyToken(cookieToken);
  } catch {
    res.clearCookie(COOKIE, { path: BASE });
    return sendUnauthorized(res);
  }
  return next();
});

// Every other /cpe/* request requires the session cookie.
router.use((req, res, next) => {
  const token = parseCookies(req)[COOKIE];
  if (!token) {
    if (req.path === "/" || req.path === "") {return sendUnauthorized(res);}
    return res.status(401).json({ error: "CPE session required — open /cpe to authenticate" });
  }
  try {
    req.cpeUser = verifyToken(token);
    next();
  } catch {
    res.clearCookie(COOKIE, { path: BASE });
    res.status(401).json({ error: "CPE session expired — open /cpe again" });
  }
});

function rewriteLocation(location) {
  if (!/^https?:\/\//i.test(location) && location.startsWith("/")) {
    return BASE + location;
  }
  return location;
}

function rewriteHtml(html) {
  let out = html;
  // Rewrite the upstream's absolute paths first, then inject the base tag.
  // Injecting first would let the href regex double-prefix the base itself.
  out = out.replace(/(href|src|action)\s*=\s*["']\//gi, `$1="${BASE}/`);
  out = out.replace(/url\(\s*\//gi, `url(${BASE}/`);
  out = out.replace(/<head([^>]*)>/i, (match) => `${match}<base href="${BASE}/">`);
  return out;
}

function proxyRequest(req, res) {
  let target;
  try {
    target = new URL(TARGET);
  } catch {
    return res.status(502).json({ error: "CPE proxy target misconfigured" });
  }

  const headers = { ...req.headers };
  headers.host = target.host;
  delete headers["accept-encoding"]; // keep upstream responses uncompressed for rewriting
  // Strip only the app's Bearer token; preserve Basic auth intended for the CPE.
  if (/^Bearer /i.test(String(headers.authorization || ""))) {
    delete headers.authorization;
  }

  const upstream = http.request(
    {
      hostname: target.hostname,
      port: target.port || 80,
      path: req.url === "/" ? "/" : req.url,
      method: req.method,
      headers,
      timeout: 20000,
    },
    (upstreamRes) => {
      const responseHeaders = { ...upstreamRes.headers };
      delete responseHeaders["content-length"];
      delete responseHeaders["transfer-encoding"];
      if (responseHeaders.location) {
        responseHeaders.location = rewriteLocation(responseHeaders.location);
      }
      if (Array.isArray(responseHeaders["set-cookie"])) {
        responseHeaders["set-cookie"] = responseHeaders["set-cookie"].map((cookie) =>
          cookie.replace(/Path=\/[^;]*/i, `Path=${BASE}`),
        );
      }
      res.writeHead(upstreamRes.statusCode || 502, responseHeaders);

      const chunks = [];
      upstreamRes.on("data", (chunk) => chunks.push(chunk));
      upstreamRes.on("end", () => {
        let body = Buffer.concat(chunks);
        const contentType = String(responseHeaders["content-type"] || "");
        if (/text\/html/i.test(contentType)) {
          body = Buffer.from(rewriteHtml(body.toString("utf8")));
        }
        res.end(body);
      });
    },
  );

  upstream.on("timeout", () => upstream.destroy(new Error("CPE request timed out")));
  upstream.on("error", (error) => {
    if (!res.headersSent) {
      res.status(502).json({ error: `CPE unreachable: ${error.message}` });
    } else {
      res.end();
    }
  });
  req.pipe(upstream);
}

router.all("*", proxyRequest);

module.exports = router;
