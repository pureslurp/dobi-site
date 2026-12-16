/**
 * Shared helpers for DoBi Updates checkout sessions (B-21).
 */
const {
  CURRENT_RELEASE,
  GRANDFATHER_LINE,
  UPDATES_LAUNCHED_AT,
  UPDATES_ADD_WINDOW_DAYS,
  PAID_STATUSES,
  CLEARED_DISPUTE_STATUSES,
  PRODUCT_LINE,
  EDITIONS,
  isEdition,
} = require("./digital-config");
const { effectiveBaseLine, lineOf } = require("./releases");

const SSD_PRODUCT_LINE = "ssd";
const UPDATES_PRODUCT_LINE = "updates";

function updatesPriceEnv() {
  return "STRIPE_PRICE_UPDATES_YEARLY";
}

function updatesCouponEnv() {
  return "STRIPE_COUPON_UPDATES_FIRST_YEAR";
}

/** Seconds since base session creation still inside the first-year window. */
function withinAddWindow(createdUnix, nowUnix = Math.floor(Date.now() / 1000)) {
  if (!Number.isFinite(createdUnix)) return false;
  return nowUnix - createdUnix <= UPDATES_ADD_WINDOW_DAYS * 86400;
}

function blockingSubscriptionStatuses() {
  return new Set(["active", "trialing", "past_due"]);
}

/** Map SSD checkout platform to a digital edition id for Updates metadata. */
function editionFromSsdPlatform(platform) {
  if (platform === "mac") return "mac-ssd";
  if (platform === "windows") return "windows-ssd";
  return null;
}

function ownerKindForBaseSession(session) {
  const meta = (session && session.metadata) || {};
  const pl = meta.product_line;
  if (session.mode === "subscription" && pl === PRODUCT_LINE && meta.updates === "attach") {
    return "combined";
  }
  if (pl === SSD_PRODUCT_LINE) return "stripe_ssd";
  if (pl === PRODUCT_LINE) return "stripe_digital";
  return null;
}

function baseEditionFromSession(session) {
  const meta = (session && session.metadata) || {};
  if (isEdition(meta.edition)) return meta.edition;
  const fromSsd = editionFromSsdPlatform(meta.platform);
  return fromSsd;
}

async function paymentIntentIdFromInvoice(stripe, invoiceId) {
  if (!invoiceId) return null;
  const listed = await stripe.invoicePayments.list({ invoice: invoiceId, limit: 1 });
  const row = listed && listed.data && listed.data[0];
  const pi = row && row.payment && row.payment.payment_intent;
  if (typeof pi === "string") return pi;
  if (pi && typeof pi === "object" && pi.id) return pi.id;
  return null;
}

async function chargeFromPaymentIntent(stripe, paymentIntentId) {
  if (!paymentIntentId) return null;
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
  const ch = pi && pi.latest_charge;
  if (ch && typeof ch === "object") return ch;
  return null;
}

async function disputesCleared(stripe, paymentIntentId) {
  if (!paymentIntentId) return false;
  const list = await stripe.disputes.list({ payment_intent: paymentIntentId, limit: 10 });
  const disputes = (list && list.data) || [];
  if (!disputes.length || (list && list.has_more)) return false;
  return disputes.every((d) => CLEARED_DISPUTE_STATUSES.includes(d.status));
}

/** @returns {null | 'refunded' | 'disputed'} */
async function chargeDenyReason(stripe, charge, paymentIntentId) {
  if (!charge || typeof charge !== "object") return null;
  if (charge.refunded) return "refunded";
  if (charge.disputed) {
    const cleared = await disputesCleared(stripe, paymentIntentId);
    if (!cleared) return "disputed";
  }
  return null;
}

/**
 * Validate a paid base Checkout Session for a late Updates add.
 * @returns {Promise<{ ok: true, session, edition, ownerKind, baseLine, firstYear: boolean }
 *                  | { ok: false, status: number, error: string }>}
 */
async function validateBaseForUpdatesAdd(stripe, sessionId, { nowUnix, offerExpiresAt } = {}) {
  const now = nowUnix != null ? nowUnix : Math.floor(Date.now() / 1000);
  let session;
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, {
      expand: ["payment_intent.latest_charge"],
    });
  } catch (err) {
    if (err && (err.statusCode === 404 || err.code === "resource_missing")) {
      return { ok: false, status: 400, error: "Invalid request" };
    }
    throw err;
  }
  if (session.status !== "complete" || !PAID_STATUSES.includes(session.payment_status)) {
    return { ok: false, status: 400, error: "Invalid request" };
  }
  const ownerKind = ownerKindForBaseSession(session);
  if (!ownerKind || ownerKind === "combined") {
    return { ok: false, status: 400, error: "Invalid request" };
  }
  const edition = baseEditionFromSession(session);
  if (!edition) return { ok: false, status: 400, error: "Invalid request" };

  const pi = session.payment_intent;
  const paymentIntentId = pi && typeof pi === "object" ? pi.id : typeof pi === "string" ? pi : null;
  const charge = pi && typeof pi === "object" ? pi.latest_charge : null;
  const chargeDeny = await chargeDenyReason(stripe, charge, paymentIntentId);
  if (chargeDeny) {
    return { ok: false, status: 400, error: "Invalid request" };
  }

  if (offerExpiresAt != null && now > offerExpiresAt) {
    return { ok: false, status: 400, error: "Invalid request" };
  }
  const firstYear = withinAddWindow(session.created, now);

  const customerId = typeof session.customer === "string" ? session.customer : session.customer && session.customer.id;
  if (customerId) {
    const subs = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
    for (const sub of (subs && subs.data) || []) {
      const sm = (sub.metadata) || {};
      if (sm.product_line !== UPDATES_PRODUCT_LINE && sm.product_line !== PRODUCT_LINE) continue;
      if (sm.updates_void) continue;
      if (blockingSubscriptionStatuses().has(sub.status)) {
        return { ok: false, status: 400, error: "Invalid request" };
      }
    }
  }

  const baseLine = effectiveBaseLine(session, {
    grandfatherLine: GRANDFATHER_LINE,
    updatesLaunchedAt: UPDATES_LAUNCHED_AT,
  });

  const ownerPi = pi && typeof pi === "object" ? pi.id : typeof pi === "string" ? pi : null;

  return {
    ok: true,
    session,
    edition,
    ownerKind,
    baseLine,
    firstYear,
    ownerRef: session.id,
    ownerPi,
    customerId,
    customerEmail: session.customer_details && session.customer_details.email,
  };
}

function buildStandaloneUpdatesSessionParams({
  origin,
  updatesPriceId,
  couponId,
  edition,
  ownerKind,
  baseLine,
  ownerRef,
  ownerPi,
  customerId,
  customerEmail,
  firstYear,
}) {
  const cfg = EDITIONS[edition];
  const bindTo = cfg ? cfg.bindTo : "machine";
  const metadata = {
    product_line: UPDATES_PRODUCT_LINE,
    edition,
    bind_to: bindTo,
    release: CURRENT_RELEASE,
    release_line: lineOf(CURRENT_RELEASE),
    owner_kind: ownerKind,
    owner_ref: ownerRef,
    base_line: baseLine,
    price_kind: firstYear ? "first_year_29" : "standard_39",
  };
  if (ownerPi) metadata.owner_pi = ownerPi;

  const params = {
    mode: "subscription",
    ui_mode: "form",
    line_items: [{ price: updatesPriceId, quantity: 1 }],
    automatic_tax: { enabled: false },
    billing_address_collection: "required",
    payment_method_types: ["card", "link"],
    metadata,
    subscription_data: { metadata },
    return_url: `${origin}/order-success.html?session_id={CHECKOUT_SESSION_ID}&type=updates`,
  };
  if (firstYear && couponId) {
    params.discounts = [{ coupon: couponId }];
  }
  if (customerId) {
    params.customer = customerId;
  } else   if (customerEmail) {
    params.customer_email = customerEmail;
  }
  return params;
}

function updatesSessionIdempotencyKey(ownerRef, firstYear) {
  const priceKind = firstYear ? "first_year_29" : "standard_39";
  return `updates-add-${ownerRef}-${priceKind}`;
}

function buildCombinedDigitalSessionParams(edition, digitalPriceId, updatesPriceId, couponId, origin) {
  const cfg = EDITIONS[edition];
  const release = CURRENT_RELEASE;
  const releaseLine = lineOf(release);
  const baseLine = releaseLine;
  const metadata = {
    edition,
    bind_to: cfg.bindTo,
    product_line: PRODUCT_LINE,
    release,
    release_line: releaseLine,
    updates: "attach",
  };
  return {
    mode: "subscription",
    ui_mode: "form",
    line_items: [
      { price: digitalPriceId, quantity: 1 },
      { price: updatesPriceId, quantity: 1 },
    ],
    discounts: [{ coupon: couponId }],
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    payment_method_types: ["card", "link"],
    metadata,
    subscription_data: {
      metadata: {
        edition,
        product_line: PRODUCT_LINE,
        owner_kind: "combined",
        base_line: baseLine,
      },
    },
    return_url: `${origin}/order-success.html?session_id={CHECKOUT_SESSION_ID}&type=digital&updates=1`,
  };
}

module.exports = {
  SSD_PRODUCT_LINE,
  UPDATES_PRODUCT_LINE,
  updatesPriceEnv,
  updatesCouponEnv,
  withinAddWindow,
  validateBaseForUpdatesAdd,
  buildStandaloneUpdatesSessionParams,
  buildCombinedDigitalSessionParams,
  paymentIntentIdFromInvoice,
  chargeFromPaymentIntent,
  chargeDenyReason,
  disputesCleared,
  ownerKindForBaseSession,
  editionFromSsdPlatform,
  updatesSessionIdempotencyKey,
};