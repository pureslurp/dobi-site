/**
 * POST /api/create-updates-session { from: "cs_…", t? }
 * Standalone DoBi Updates subscription (7-day $29 add after a digital or SSD base order).
 * Optional `t` is the key-email signed offer (`<x>.<sig>`, u1 HMAC); `{from}` alone uses session age.
 */
const { baseUrl } = require("./_lib/base-url");
const { reportError } = require("./_lib/error-reporter");
const { updatesEnabled } = require("./_digital/digital-config");
const { verifyUpdatesAddToken } = require("./_digital/link-token");
const {
  updatesPriceEnv,
  updatesCouponEnv,
  validateBaseForUpdatesAdd,
  buildStandaloneUpdatesSessionParams,
} = require("./_digital/updates-checkout");

const API_VERSION = "2026-03-25.dahlia";
const GENERIC_ERROR = "Checkout couldn't start. Please try again in a moment.";

function parseBody(req) {
  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body || "{}");
    } catch {
      return null;
    }
  }
  return body || {};
}

function makeHandler(StripeCtor, { report = reportError } = {}) {
  return async function handler(req, res) {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");

    if (!updatesEnabled()) {
      return res.status(404).json({ error: "Not found" });
    }
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret || !secret.startsWith("sk_")) {
      console.error("create-updates-session: STRIPE_SECRET_KEY missing or malformed");
      return res.status(500).json({ error: GENERIC_ERROR });
    }

    const body = parseBody(req);
    if (!body) {
      return res.status(400).json({ error: "Invalid JSON body" });
    }
    const from = body.from;
    if (typeof from !== "string" || !from.startsWith("cs_")) {
      return res.status(400).json({ error: "Invalid request" });
    }

    const nowUnix = Math.floor(Date.now() / 1000);
    let offerExpiresAt = null;
    const rawToken = body.t;
    if (rawToken != null && rawToken !== "") {
      if (typeof rawToken !== "string") {
        return res.status(400).json({ error: "Invalid request" });
      }
      const linkSecret = process.env.DOWNLOAD_LINK_SECRET;
      if (!linkSecret) {
        console.error("create-updates-session: DOWNLOAD_LINK_SECRET missing for signed add link");
        return res.status(500).json({ error: GENERIC_ERROR });
      }
      const tok = verifyUpdatesAddToken(from, rawToken, linkSecret, nowUnix);
      if (!tok.ok) {
        return res.status(400).json({ error: "Invalid request" });
      }
      offerExpiresAt = tok.expiresAt;
    }

    const priceId = process.env[updatesPriceEnv()];
    if (!priceId || !priceId.startsWith("price_")) {
      console.error("create-updates-session: updates price env missing or malformed");
      return res.status(500).json({ error: GENERIC_ERROR });
    }
    const couponId = process.env[updatesCouponEnv()];

    const stripe = new StripeCtor(secret, { apiVersion: API_VERSION });
    try {
      const validated = await validateBaseForUpdatesAdd(stripe, from, { nowUnix, offerExpiresAt });
      if (!validated.ok) {
        return res.status(validated.status).json({ error: validated.error });
      }
      if (validated.firstYear && (!couponId || !couponId.trim())) {
        console.error("create-updates-session: coupon env missing for first-year offer");
        return res.status(500).json({ error: GENERIC_ERROR });
      }

      const params = buildStandaloneUpdatesSessionParams({
        origin: baseUrl(req),
        updatesPriceId: priceId,
        couponId: validated.firstYear ? couponId.trim() : null,
        edition: validated.edition,
        ownerKind: validated.ownerKind,
        baseLine: validated.baseLine,
        ownerRef: validated.ownerRef,
        ownerPi: validated.ownerPi,
        customerId: validated.customerId,
        customerEmail: validated.customerEmail,
        firstYear: validated.firstYear,
      });

      const session = await stripe.checkout.sessions.create(params);
      if (!session.client_secret) {
        console.error("create-updates-session: session has no client_secret");
        return res.status(500).json({ error: GENERIC_ERROR });
      }
      return res.status(200).json({ clientSecret: session.client_secret });
    } catch (err) {
      console.error("create-updates-session: Stripe error -", err && err.message);
      Promise.resolve(report({
        endpoint: "create-updates-session",
        stripeError: err,
        userAgent: req.headers && req.headers["user-agent"],
      })).catch(() => {});
      return res.status(500).json({ error: GENERIC_ERROR });
    }
  };
}

module.exports = makeHandler(require("stripe"));
module.exports.makeHandler = makeHandler;