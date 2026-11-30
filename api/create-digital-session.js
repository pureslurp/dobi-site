/**
 * POST /api/create-digital-session {edition}
 * Stripe Checkout Session for a $69 digital edition (no shipping). The key
 * and download link are emailed by the PythonAnywhere webhook
 * (/stripe-license) on checkout.session.completed.
 *
 * Returns 404 in Production unless DIGITAL_CHECKOUT_ENABLED=1.
 * The SSD (hardware) checkout is api/create-embedded-session.js; this file
 * never calls it.
 */
const { baseUrl } = require("./lib/base-url");
const { reportError } = require("./lib/error-reporter");
const {
  EDITIONS,
  ALLOWED_COUNTRIES,
  ALLOW_PROMOTION_CODES,
  PRODUCT_LINE,
  RELEASE,
  isEdition,
  digitalCheckoutEnabled,
} = require("./_digital/digital-config");

const API_VERSION = "2026-03-25.dahlia";
// Shown to buyers; config details go to the server log only.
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

function buildSessionParams(edition, priceId, origin) {
  const cfg = EDITIONS[edition];
  const metadata = {
    edition,
    bind_to: cfg.bindTo,
    product_line: PRODUCT_LINE,
    release: RELEASE,
  };
  return {
    mode: "payment",
    ui_mode: "form",
    line_items: [{ price: priceId, quantity: 1 }],
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    customer_creation: "always",
    allow_promotion_codes: ALLOW_PROMOTION_CODES,
    payment_method_types: ["card", "link"],
    payment_intent_data: { metadata },
    metadata,
    return_url: `${origin}/order-success.html?session_id={CHECKOUT_SESSION_ID}&type=digital`,
  };
}

function makeHandler(StripeCtor, { report = reportError } = {}) {
  return async function handler(req, res) {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");

    if (!digitalCheckoutEnabled()) {
      return res.status(404).json({ error: "Not found" });
    }
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret || !secret.startsWith("sk_")) {
      console.error("create-digital-session: STRIPE_SECRET_KEY missing or malformed");
      return res.status(500).json({ error: GENERIC_ERROR });
    }

    const body = parseBody(req);
    if (!body) {
      return res.status(400).json({ error: "Invalid JSON body" });
    }
    const edition = body.edition;
    if (!isEdition(edition)) {
      return res.status(400).json({ error: "Invalid edition" });
    }

    const priceEnv = EDITIONS[edition].priceEnv;
    const priceId = process.env[priceEnv];
    if (!priceId || !priceId.startsWith("price_")) {
      console.error(`create-digital-session: ${priceEnv} missing or malformed`);
      return res.status(500).json({ error: GENERIC_ERROR });
    }

    const stripe = new StripeCtor(secret, { apiVersion: API_VERSION });
    try {
      const session = await stripe.checkout.sessions.create(
        buildSessionParams(edition, priceId, baseUrl(req))
      );
      if (!session.client_secret) {
        console.error("create-digital-session: session has no client_secret");
        return res.status(500).json({ error: GENERIC_ERROR });
      }
      return res.status(200).json({
        clientSecret: session.client_secret,
        allowedCountries: ALLOWED_COUNTRIES,
      });
    } catch (err) {
      console.error("create-digital-session: Stripe error -", err && err.message,
        "code:", err && err.code, "type:", err && err.type);
      Promise.resolve(report({
        endpoint: "create-digital-session",
        stripeError: err,
        platform: edition,
        userAgent: req.headers && req.headers["user-agent"],
      })).catch(() => {});
      return res.status(500).json({ error: GENERIC_ERROR });
    }
  };
}

module.exports = makeHandler(require("stripe"));
module.exports.makeHandler = makeHandler;
module.exports.buildSessionParams = buildSessionParams;
