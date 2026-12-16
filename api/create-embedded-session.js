/**
 * POST /api/create-embedded-session {platform}
 * Stripe Checkout Session (ui_mode "form") for the $199 DoBi SSD.
 * Shipping starts as a $0 placeholder; update-checkout-shipping.js swaps in
 * the ZIP-zone rate once the buyer completes their address.
 *
 * Sales tax: Stripe Tax (automatic_tax). Price is tax-exclusive. Tax is
 * computed from the shipping address. The product tax code comes from the
 * Stripe Product behind STRIPE_PRICE_SSD_* (live: txcd_34040003, Computer
 * Drives); shipping rates carry txcd_92010001 (lib/checkout-shipping.js).
 */
const { baseUrl } = require("./_lib/base-url");
const { buildDummyShippingOptions } = require("./_lib/checkout-shipping");
const { reportError } = require("./_lib/error-reporter");
const { updatesEnabled, UPDATES_ADD_WINDOW_DAYS } = require("./_digital/digital-config");
const { formatUpdatesAddToken } = require("./_digital/link-token");

function parseBody(req) {
  let body = req.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body || "{}");
    } catch {
      return null;
    }
  }
  return body;
}

const API_VERSION = "2026-03-25.dahlia";

function buildSessionParams(platform, priceId, origin) {
  return {
    mode: "payment",
    ui_mode: "form",
    line_items: [{ price: priceId, quantity: 1 }],
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    customer_creation: "always",
    shipping_address_collection: { allowed_countries: ["US"] },
    shipping_options: buildDummyShippingOptions(),
    return_url: `${origin}/order-success.html?session_id={CHECKOUT_SESSION_ID}`,
    metadata: updatesEnabled() ? { platform, product_line: "ssd" } : { platform },
  };
}

function makeHandler(StripeCtor) {
  return async function handler(req, res) {
    res.setHeader("Content-Type", "application/json");

    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");
      return res.status(204).end();
    }

    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    const secret = process.env.STRIPE_SECRET_KEY;
    if (!secret || !secret.startsWith("sk_")) {
      return res.status(500).json({
        error: "Stripe is not configured. Set STRIPE_SECRET_KEY in Vercel.",
      });
    }

    const body = parseBody(req);
    if (!body) {
      return res.status(400).json({ error: "Invalid JSON body" });
    }

    const platform = body.platform;
    if (platform !== "mac" && platform !== "windows") {
      return res.status(400).json({ error: "Invalid platform" });
    }

    // Physical $199 SSD. A friend code must not apply here, even if the
    // client sends one. Do not read body.code and do not call
    // promotionCodes.list. The four digital products are a different endpoint.

    const priceEnv = platform === "mac" ? "STRIPE_PRICE_SSD_MAC" : "STRIPE_PRICE_SSD_WINDOWS";
    const priceId = process.env[priceEnv];
    if (!priceId || !priceId.startsWith("price_")) {
      return res.status(500).json({
        error: `Missing ${priceEnv} (Stripe Price ID from Dashboard → Products).`,
      });
    }

    const origin = baseUrl(req);
    const stripe = new StripeCtor(secret, { apiVersion: API_VERSION });

    try {
      const session = await stripe.checkout.sessions.create(
        buildSessionParams(platform, priceId, origin)
      );

      if (updatesEnabled() && session.id) {
        const linkSecret = process.env.DOWNLOAD_LINK_SECRET;
        if (linkSecret) {
          const created = Number(session.created) || Math.floor(Date.now() / 1000);
          const offerX = created + UPDATES_ADD_WINDOW_DAYS * 86400;
          const addT = formatUpdatesAddToken(linkSecret, session.id, offerX);
          try {
            await stripe.checkout.sessions.update(session.id, {
              return_url: `${origin}/order-success.html?session_id=${session.id}&add_t=${encodeURIComponent(addT)}`,
            });
          } catch (updateErr) {
            console.error(
              "create-embedded-session: add_t return_url update failed -",
              updateErr && updateErr.message
            );
          }
        }
      }

      if (!session.client_secret) {
        console.error("create-embedded-session: missing client_secret");
        return res.status(500).json({
          error: "Checkout couldn't start. Please try again in a moment.",
        });
      }

      return res.status(200).json({ clientSecret: session.client_secret });
    } catch (err) {
      console.error("create-embedded-session: Stripe error -", err && err.message, "code:", err && err.code, "type:", err && err.type);
    
      reportError({
        endpoint: "create-embedded-session",
        stripeError: err,
        platform,
        userAgent: req.headers["user-agent"],
      }).catch(() => {});
    
      return res.status(500).json({
        error: "Checkout couldn't start. Please try again in a moment.",
      });
    }
  };
}

module.exports = makeHandler(require("stripe"));
module.exports.makeHandler = makeHandler;
module.exports.buildSessionParams = buildSessionParams;
