/**
 * Public M-Pesa API paths used by external systems:
 *
 *   POST /payments/stk/callback          STK callback (Safaricom, no auth)
 *   POST /payments/c2b/validation        C2B validation (shared secret)
 *   POST /payments/c2b/confirmation      C2B confirmation (shared secret)
 *   POST /payments/stk/push              STK initiation (authenticated)
 *   POST /payments/stk/query             STK status query (authenticated)
 *   POST /payments/c2b/register          C2B URL registration (admin)
 *
 * These alias the existing, tested handlers rather than duplicating logic.
 */

const express = require("express");
const paymentsRoutes = require("./payments");
const c2bPublic = require("./mpesaC2BPublic");
const { authenticate } = require("../middleware/auth");
const { paymentLimiter } = require("../middleware/rateLimiter");

const router = express.Router();

// Middleware factories need req at call time, not definition time.
function rewrite(fn) {
  return (req, res, next) => {
    const original = req.url;
    const rewritten = fn(original);
    if (rewritten !== original) {
      req.url = rewritten;
    }
    next();
  };
}

// 1. STK Push callback — public, verified against Daraja by the handler.
router.use("/stk/callback", paymentsRoutes.mpesaCallbackRouter);

// 2 & 3. C2B validation/confirmation — secret passed as ?key= or x-mpesa-secret.
const c2bAlias = express.Router();
c2bAlias.use(
  rewrite((url) => {
    if (url.startsWith("/validation")) {
      return `/validate${url.slice("/validation".length)}`;
    }
    if (url.startsWith("/confirmation")) {
      return `/confirm${url.slice("/confirmation".length)}`;
    }
    return url;
  }),
);
c2bAlias.use(c2bPublic);
router.use("/c2b", c2bAlias);

// 4 & 5. STK initiation/status — authenticated, same logic as the dashboard.
const stkAlias = express.Router();
stkAlias.use(
  rewrite((url) => {
    if (url.startsWith("/push")) {
      return `/mpesa/stk${url.slice("/push".length)}`;
    }
    if (url.startsWith("/query")) {
      return `/mpesa/stk/check${url.slice("/query".length)}`;
    }
    return url;
  }),
);
router.use("/stk", authenticate, paymentLimiter, stkAlias, paymentsRoutes);

// 6. C2B URL registration — admin only (the route itself enforces the role).
router.post(
  "/c2b/register",
  authenticate,
  paymentLimiter,
  rewrite(() => "/mpesa/c2b/register"),
  paymentsRoutes,
);

module.exports = router;
