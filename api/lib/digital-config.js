/**
 * Digital editions sold on Stripe (Phase 1). Every business rule Sean may
 * change lives here, so an answer is a one-line edit:
 *
 * - Price: $69 plus tax. Amount and tax_behavior ("exclusive") are set on the
 *   Stripe Price objects; the Price IDs come from env vars (PRICE_ENV below).
 * - US-only: ALLOWED_COUNTRIES. Checkout can't restrict billing countries, so
 *   the checkout page blocks other countries before payment and the webhook
 *   logs any that slip through. A Stripe Radar rule is the hard backstop.
 * - Promo codes: ALLOW_PROMOTION_CODES.
 * - Download link lifetime: LINK_TTL_DAYS (minted by the PA webhook; shown on
 *   the expired-link page). Presigned R2 URL lifetime: PRESIGN_TTL_SECONDS.
 * - Current release files: RELEASE / OBJECT_KEYS. Bucket name: R2_BUCKET env.
 */

const RELEASE = "1.4.2";

const EDITIONS = {
  mac: {
    priceEnv: "STRIPE_PRICE_DIGITAL_MAC",
    bindTo: "machine",
    label: "DoBi -- Mac",
    objectKey: `v${RELEASE}/DoBi-darwin-v${RELEASE}.zip`,
  },
  "mac-ssd": {
    priceEnv: "STRIPE_PRICE_DIGITAL_MAC_SSD",
    bindTo: "drive",
    label: "DoBi -- Mac SSD",
    objectKey: `v${RELEASE}/DoBi-darwin-portable-ssd-v${RELEASE}.zip`,
  },
  windows: {
    priceEnv: "STRIPE_PRICE_DIGITAL_WINDOWS",
    bindTo: "machine",
    label: "DoBi -- Windows",
    objectKey: `v${RELEASE}/DoBi-windows-v${RELEASE}.zip`,
  },
  "windows-ssd": {
    priceEnv: "STRIPE_PRICE_DIGITAL_WINDOWS_SSD",
    bindTo: "drive",
    label: "DoBi -- Windows SSD",
    objectKey: `v${RELEASE}/DoBi-windows-portable-ssd-v${RELEASE}.zip`,
  },
};

const ALLOWED_COUNTRIES = ["US"];
const ALLOW_PROMOTION_CODES = true;
const LINK_TTL_DAYS = 30;
const PRESIGN_TTL_SECONDS = 6 * 60 * 60;
const PRODUCT_LINE = "digital";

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

module.exports = {
  RELEASE,
  EDITIONS,
  ALLOWED_COUNTRIES,
  ALLOW_PROMOTION_CODES,
  LINK_TTL_DAYS,
  PRESIGN_TTL_SECONDS,
  PRODUCT_LINE,
  isEdition,
  digitalCheckoutEnabled,
};
