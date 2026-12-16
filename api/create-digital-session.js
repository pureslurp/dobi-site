/**
 * POST /api/create-digital-session {edition, code?}
 * Stripe Checkout Session for a $69 digital edition (no shipping). The key
 * and download link are emailed by the PythonAnywhere webhook
 * (/stripe-license) on checkout.session.completed.
 *
 * Optional `code` comes from a private link (?code=). A usable promotion
 * code is attached as a discount. Anything else checks out at the normal
 * price: the response never says whether the code exists.
 *
 * Returns 404 in Production unless DIGITAL_CHECKOUT_ENABLED=1.
 * The SSD (hardware) checkout is api/create-embedded-session.js; this file
 * never calls it and never prices that product.
 */
const { baseUrl } = require("./_lib/base-url");
const { reportError } = require("./_lib/error-reporter");
const {
  EDITIONS,
  ALLOWED_COUNTRIES,
  ALLOW_PROMOTION_CODES,
  PRODUCT_LINE,
  CURRENT_RELEASE,
  isEdition,
  digitalCheckoutEnabled,
  updatesEnabled,
  UPDATES_ADD_WINDOW_DAYS,
} = require("./_digital/digital-config");
const { formatUpdatesAddToken } = require("./_digital/link-token");
const { lineOf } = require("./_digital/releases");
const {
  updatesPriceEnv,
  updatesCouponEnv,
  buildCombinedDigitalSessionParams,
} = require("./_digital/updates-checkout");

const API_VERSION = "2026-03-25.dahlia";
// Shown to buyers; config details go to the server log only.
const GENERIC_ERROR = "Checkout couldn't start. Please try again in a moment.";
// One line, no code and no Stripe message (those can echo the code).
const PROMO_SKIPPED = "create-digital-session: promotion code not applied";
// Stripe's own max is 500. Cap junk query strings before any lookup.
// Allowed characters match Stripe: letters, digits, dashes.
const PROMO_CODE_MAX_LEN = 40;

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

function normalizePromoCode(raw) {
  if (typeof raw !== "string") return null;
  const code = raw.trim().toUpperCase();
  if (!code || code.length > PROMO_CODE_MAX_LEN) return null;
  if (!/^[A-Z0-9-]+$/.test(code)) return null;
  return code;
}

function redemptionExhausted(obj) {
  if (!obj || obj.max_redemptions == null) return false;
  const max = Number(obj.max_redemptions);
  if (!Number.isFinite(max)) return false;
  const used = Number(obj.times_redeemed || 0);
  return used >= max;
}

function promoExpired(promo) {
  if (!promo || promo.expires_at == null) return false;
  const sec = Number(promo.expires_at);
  return Number.isFinite(sec) && sec * 1000 <= Date.now();
}

// Dahlia returns the coupon on promotion.coupon (id unless expanded).
// Older responses put the coupon object on promo.coupon.
function couponReference(promo) {
  if (!promo || typeof promo !== "object") return null;
  if (promo.coupon != null) return promo.coupon;
  const promotion = promo.promotion;
  if (promotion && promotion.coupon != null) return promotion.coupon;
  return null;
}

async function loadCoupon(stripe, promo) {
  const ref = couponReference(promo);
  if (!ref) return null;
  if (typeof ref === "object") return ref;
  if (typeof ref !== "string") return null;
  return stripe.coupons.retrieve(ref);
}

// Promotion code id to attach, or null to charge the normal price.
// Never throws. Logs at most one generic line, with no code in it.
async function resolvePromotionCodeId(stripe, raw) {
  const provided = typeof raw === "string" && raw.trim() !== "";
  const code = normalizePromoCode(raw);
  if (!code) {
    if (provided) console.error(PROMO_SKIPPED);
    return null;
  }
  try {
    const listed = await stripe.promotionCodes.list({ code, active: true, limit: 1 });
    const promo = listed && Array.isArray(listed.data) ? listed.data[0] : null;
    if (!promo || promo.active === false || typeof promo.id !== "string" || !promo.id
      || redemptionExhausted(promo) || promoExpired(promo)) {
      console.error(PROMO_SKIPPED);
      return null;
    }
    const coupon = await loadCoupon(stripe, promo);
    if (!coupon || coupon.valid !== true || redemptionExhausted(coupon)) {
      console.error(PROMO_SKIPPED);
      return null;
    }
    return { id: promo.id, percentOff: Number(coupon.percent_off) };
  } catch (err) {
    console.error(PROMO_SKIPPED);
    return null;
  }
}

function buildSessionParams(edition, priceId, origin, discount, { attachUpdates = false, updatesPriceId, updatesCouponId } = {}) {
  if (attachUpdates && updatesPriceId && updatesCouponId) {
    return buildCombinedDigitalSessionParams(
      edition, priceId, updatesPriceId, updatesCouponId, origin
    );
  }
  const cfg = EDITIONS[edition];
  const metadata = {
    edition,
    bind_to: cfg.bindTo,
    product_line: PRODUCT_LINE,
    release: CURRENT_RELEASE,
    release_line: lineOf(CURRENT_RELEASE),
  };
  // Billing address stays required even when a 100% code zeroes the total.
  // Stripe then skips the card (no_payment_required) but still collects the
  // country the fulfillment check reads. Tax runs on the discounted amount.
  const params = {
    mode: "payment",
    ui_mode: "form",
    line_items: [{ price: priceId, quantity: 1 }],
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    customer_creation: "always",
    payment_method_types: ["card", "link"],
    payment_intent_data: { metadata },
    metadata,
    return_url: `${origin}/order-success.html?session_id={CHECKOUT_SESSION_ID}&type=digital`,
  };
  // discounts and allow_promotion_codes cannot both be set. With no
  // friend-code discount the public box stays off (ALLOW_PROMOTION_CODES).
  if (discount && discount.id) {
    params.discounts = [{ promotion_code: discount.id }];
    // 100% off does not create a PaymentIntent. payment_intent_data on a
    // zero total is rejected; the edition still rides on session metadata.
    if (discount.percentOff === 100) delete params.payment_intent_data;
  } else {
    params.allow_promotion_codes = ALLOW_PROMOTION_CODES;
  }
  return params;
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

    const wantsUpdates = body.updates === true || body.updates === "true" || body.updates === 1;
    if (wantsUpdates && updatesEnabled()) {
      if (typeof body.code === "string" && body.code.trim() !== "") {
        return res.status(400).json({ error: "Invalid request" });
      }
    }

    const priceEnv = EDITIONS[edition].priceEnv;
    const priceId = process.env[priceEnv];
    if (!priceId || !priceId.startsWith("price_")) {
      console.error(`create-digital-session: ${priceEnv} missing or malformed`);
      return res.status(500).json({ error: GENERIC_ERROR });
    }

    const attachUpdates = wantsUpdates && updatesEnabled();
    let updatesPriceId;
    let updatesCouponId;
    if (attachUpdates) {
      updatesPriceId = process.env[updatesPriceEnv()];
      updatesCouponId = process.env[updatesCouponEnv()];
      if (!updatesPriceId || !updatesPriceId.startsWith("price_")
        || !updatesCouponId || !updatesCouponId.trim()) {
        console.error("create-digital-session: Updates Stripe env missing or malformed");
        return res.status(500).json({ error: GENERIC_ERROR });
      }
    }

    const stripe = new StripeCtor(secret, { apiVersion: API_VERSION });
    try {
      const discount = attachUpdates ? null : await resolvePromotionCodeId(stripe, body.code);
      const origin = baseUrl(req);
      const session = await stripe.checkout.sessions.create(
        buildSessionParams(edition, priceId, origin, discount, {
          attachUpdates,
          updatesPriceId,
          updatesCouponId: updatesCouponId && updatesCouponId.trim(),
        })
      );
      if (!attachUpdates && updatesEnabled() && session.id) {
        const linkSecret = process.env.DOWNLOAD_LINK_SECRET;
        if (linkSecret) {
          const created = Number(session.created) || Math.floor(Date.now() / 1000);
          const offerX = created + UPDATES_ADD_WINDOW_DAYS * 86400;
          const addT = formatUpdatesAddToken(linkSecret, session.id, offerX);
          try {
            await stripe.checkout.sessions.update(session.id, {
              return_url: `${origin}/order-success.html?session_id=${session.id}&type=digital&add_t=${encodeURIComponent(addT)}`,
            });
          } catch (updateErr) {
            console.error(
              "create-digital-session: add_t return_url update failed -",
              updateErr && updateErr.message
            );
          }
        }
      }
      if (!session.client_secret) {
        console.error("create-digital-session: session has no client_secret");
        return res.status(500).json({ error: GENERIC_ERROR });
      }
      const payload = {
        clientSecret: session.client_secret,
        allowedCountries: ALLOWED_COUNTRIES,
      };
      if (updatesEnabled()) payload.updatesOffer = true;
      return res.status(200).json(payload);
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
