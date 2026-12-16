/**
 * Digital editions sold on Stripe (Phase 1). Every business rule Sean may
 * change lives here, so an answer is a one-line edit:
 *
 * - Price: $69 plus tax. Amount and tax_behavior ("exclusive") are set on the
 *   Stripe Price objects; the Price IDs come from env vars (PRICE_ENV below).
 * - US-only: ALLOWED_COUNTRIES. Checkout can't restrict billing countries, so
 *   the checkout page shows an inline message and won't confirm a non-US
 *   billing address it can see. That is client-side only: nothing on the
 *   server rejects or logs non-US orders. A Stripe Radar rule would be the
 *   hard backstop.
 * - Promo codes: ALLOW_PROMOTION_CODES. Off, so checkout has no public code
 *   box and a typed code cannot be applied. Friend-code links are resolved
 *   in create-digital-session and do not change this flag.
 * - Download link lifetime: LINK_TTL_DAYS, the only place this site sets it
 *   (shown on the expired-link page). The links themselves are minted by the
 *   PA webhook, whose own LINK_TTL_DAYS must match. Presigned R2 URL lifetime: PRESIGN_TTL_SECONDS.
 * - Current release for new checkouts: CURRENT_RELEASE from api/_digital/releases.json.
 *   Served file paths come from the same manifest at /download time (never from here).
 * - Grandfather line (Q1): GRANDFATHER_LINE in the manifest; buyers before UPDATES_LAUNCHED_AT
 *   get max(their purchase line, GRANDFATHER_LINE). Null UPDATES_LAUNCHED_AT means Updates
 *   has not launched yet, so every current session is grandfathered.
 */

const manifest = require("./releases.json");

const CURRENT_RELEASE = manifest.current;
const GRANDFATHER_LINE = manifest.grandfather_line || "1.5";
/** ISO timestamp when Updates went live; null = not launched (grandfather everyone). */
const UPDATES_LAUNCHED_AT = null;

const EDITIONS = {
  mac: {
    priceEnv: "STRIPE_PRICE_DIGITAL_MAC",
    bindTo: "machine",
    label: "DoBi -- Mac",
  },
  "mac-ssd": {
    priceEnv: "STRIPE_PRICE_DIGITAL_MAC_SSD",
    bindTo: "drive",
    label: "DoBi -- Mac SSD",
  },
  windows: {
    priceEnv: "STRIPE_PRICE_DIGITAL_WINDOWS",
    bindTo: "machine",
    label: "DoBi -- Windows",
  },
  "windows-ssd": {
    priceEnv: "STRIPE_PRICE_DIGITAL_WINDOWS_SSD",
    bindTo: "drive",
    label: "DoBi -- Windows SSD",
  },
};

const ALLOWED_COUNTRIES = ["US"];
const ALLOW_PROMOTION_CODES = false;
const LINK_TTL_DAYS = 30;
const PRESIGN_TTL_SECONDS = 6 * 60 * 60;
const PRODUCT_LINE = "digital";
// Checkout Session payment_status values that count as paid. A 100%-off promo
// code completes with "no_payment_required" and no PaymentIntent.
const PAID_STATUSES = ["paid", "no_payment_required"];
// Dispute statuses that no longer block downloads (won, or an inquiry closed
// without becoming a chargeback).
const CLEARED_DISPUTE_STATUSES = ["won", "warning_closed"];

function isEdition(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(EDITIONS, value);
}

/** Digital checkout is off in Production until DIGITAL_CHECKOUT_ENABLED=1. */
function digitalCheckoutEnabled(env = process.env) {
  if (env.VERCEL_ENV === "production") {
    return env.DIGITAL_CHECKOUT_ENABLED === "1";
  }
  return true;
}

/** DoBi Updates checkout and download rules; off until UPDATES_ENABLED=1. */
function updatesEnabled(env = process.env) {
  return env.UPDATES_ENABLED === "1";
}

const UPDATES_ADD_WINDOW_DAYS = 7;
const UPDATES_REFUND_WINDOW_DAYS = 30;

module.exports = {
  CURRENT_RELEASE,
  GRANDFATHER_LINE,
  UPDATES_LAUNCHED_AT,
  UPDATES_ADD_WINDOW_DAYS,
  UPDATES_REFUND_WINDOW_DAYS,
  EDITIONS,
  ALLOWED_COUNTRIES,
  ALLOW_PROMOTION_CODES,
  LINK_TTL_DAYS,
  PRESIGN_TTL_SECONDS,
  PRODUCT_LINE,
  PAID_STATUSES,
  CLEARED_DISPUTE_STATUSES,
  isEdition,
  digitalCheckoutEnabled,
  updatesEnabled,
};