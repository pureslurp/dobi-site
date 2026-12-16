/**
 * Download-time entitlement check. The app never checks anything at runtime;
 * this only decides whether /download may mint a file URL.
 */
const {
  PRODUCT_LINE,
  PAID_STATUSES,
  CLEARED_DISPUTE_STATUSES,
  GRANDFATHER_LINE,
  UPDATES_LAUNCHED_AT,
  isEdition,
} = require("./digital-config");
const { effectiveBaseLine } = require("./releases");
const {
  UPDATES_PRODUCT_LINE,
  paymentIntentIdFromInvoice,
  chargeFromPaymentIntent,
} = require("./updates-checkout");

const DENY = (reason) => ({ allowed: false, reason });

function subscriptionVoid(sub) {
  const m = (sub && sub.metadata) || {};
  return m.updates_void != null && m.updates_void !== "";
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

async function disputesCleared(stripe, paymentIntentId) {
  if (!paymentIntentId) return false;
  const list = await stripe.disputes.list({ payment_intent: paymentIntentId, limit: 10 });
  const disputes = (list && list.data) || [];
  if (!disputes.length || (list && list.has_more)) return false;
  return disputes.every((d) => CLEARED_DISPUTE_STATUSES.includes(d.status));
}

function updatesLinePeriodEndFromInvoice(invoice) {
  const lines = (invoice && invoice.lines && invoice.lines.data) || [];
  for (const line of lines) {
    const priceRef = line.pricing && line.pricing.price_details && line.pricing.price_details.price;
    const priceId = typeof priceRef === "string" ? priceRef : priceRef && priceRef.id;
    const meta = (line.metadata) || {};
    if (meta.product_line === UPDATES_PRODUCT_LINE || line.description === "DoBi Updates") {
      if (line.period && line.period.end) {
        return new Date(line.period.end * 1000).toISOString();
      }
    }
    if (priceId && process.env.STRIPE_PRICE_UPDATES_YEARLY === priceId && line.period && line.period.end) {
      return new Date(line.period.end * 1000).toISOString();
    }
  }
  const first = lines[0];
  if (first && first.period && first.period.end) {
    return new Date(first.period.end * 1000).toISOString();
  }
  return null;
}

async function resolveUpdatesState(stripe, session) {
  const none = { state: "none" };
  const customerId = typeof session.customer === "string"
    ? session.customer
    : session.customer && session.customer.id;

  let subscription = null;
  const subRef = session.subscription;
  if (subRef) {
    const subId = typeof subRef === "string" ? subRef : subRef.id;
    if (subId) {
      subscription = await stripe.subscriptions.retrieve(subId, { expand: ["latest_invoice"] });
    }
  } else if (customerId) {
    const listed = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
    for (const sub of (listed && listed.data) || []) {
      const sm = sub.metadata || {};
      if (sm.product_line === UPDATES_PRODUCT_LINE) {
        subscription = sub;
        break;
      }
      if (session.mode === "subscription" && sm.product_line === PRODUCT_LINE && sm.owner_kind === "combined") {
        subscription = sub;
        break;
      }
    }
  }
  if (!subscription) return none;
  if (subscriptionVoid(subscription)) return none;

  const status = subscription.status;
  if (status === "active" || status === "trialing") {
    return { state: "active" };
  }

  let paidThrough = null;
  const item = subscription.items && subscription.items.data && subscription.items.data[0];
  if (item && item.current_period_end) {
    paidThrough = new Date(item.current_period_end * 1000).toISOString();
  }
  const invRef = subscription.latest_invoice;
  if (invRef) {
    const invoiceId = typeof invRef === "string" ? invRef : invRef.id;
    const invoice = typeof invRef === "object" ? invRef
      : await stripe.invoices.retrieve(invoiceId);
    const fromLine = updatesLinePeriodEndFromInvoice(invoice);
    if (fromLine) paidThrough = fromLine;
  }
  if (!paidThrough) return none;
  return { state: "lapsed", paidThrough };
}

async function baseChargeCheck(stripe, session, meta) {
  const mode = session.mode || "payment";
  if (mode === "payment") {
    const pi = session.payment_intent;
    const paymentIntentId = pi && typeof pi === "object" ? pi.id : typeof pi === "string" ? pi : null;
    const charge = pi && typeof pi === "object" ? pi.latest_charge : null;
    const deny = await chargeDenyReason(stripe, charge, paymentIntentId);
    if (deny) return DENY(deny);
    return null;
  }
  if (mode === "subscription") {
    const invoiceId = typeof session.invoice === "string" ? session.invoice : session.invoice && session.invoice.id;
    const piId = await paymentIntentIdFromInvoice(stripe, invoiceId);
    const charge = await chargeFromPaymentIntent(stripe, piId);
    const deny = await chargeDenyReason(stripe, charge, piId);
    if (deny) return DENY(deny);
    return null;
  }
  return DENY("unsupported_mode");
}

async function ownerBaseChargeCheck(stripe, meta) {
  const ownerPi = meta.owner_pi;
  if (!ownerPi) return null;
  const charge = await chargeFromPaymentIntent(stripe, ownerPi);
  const deny = await chargeDenyReason(stripe, charge, ownerPi);
  if (deny) return DENY(deny);
  return null;
}

class StripeSessionEntitlements {
  constructor(stripe) {
    this.stripe = stripe;
  }

  async check({ subject, asset }) {
    if (!subject || subject.type !== "checkout_session") return DENY("unsupported_subject");
    if (!asset || asset.kind !== "base" || !isEdition(asset.edition)) {
      return DENY("unsupported_asset");
    }
    let session;
    try {
      session = await this.stripe.checkout.sessions.retrieve(subject.id, {
        expand: ["payment_intent.latest_charge", "subscription"],
      });
    } catch (err) {
      if (err && (err.statusCode === 404 || err.code === "resource_missing")) {
        return DENY("not_found");
      }
      throw err;
    }
    const meta = (session && session.metadata) || {};
    const pl = meta.product_line;
    if (pl !== PRODUCT_LINE && pl !== UPDATES_PRODUCT_LINE) return DENY("not_digital");
    if (pl === PRODUCT_LINE && meta.edition !== asset.edition) return DENY("wrong_edition");
    if (pl === UPDATES_PRODUCT_LINE && meta.edition !== asset.edition) return DENY("wrong_edition");
    if (session.status !== "complete") return DENY("incomplete");
    if (!PAID_STATUSES.includes(session.payment_status)) return DENY("unpaid");

    if (pl === PRODUCT_LINE) {
      const baseDeny = await baseChargeCheck(this.stripe, session, meta);
      if (baseDeny) return baseDeny;
    } else {
      const ownerDeny = await ownerBaseChargeCheck(this.stripe, meta);
      if (ownerDeny) return ownerDeny;
    }

    const resolvedBaseLine = pl === UPDATES_PRODUCT_LINE && meta.base_line
      ? meta.base_line
      : effectiveBaseLine(session, {
        grandfatherLine: GRANDFATHER_LINE,
        updatesLaunchedAt: UPDATES_LAUNCHED_AT,
      });

    let updates = { state: "none" };
    if (pl === PRODUCT_LINE && session.mode === "subscription" && meta.updates === "attach") {
      updates = await resolveUpdatesState(this.stripe, session);
    } else if (pl === UPDATES_PRODUCT_LINE) {
      updates = await resolveUpdatesState(this.stripe, session);
    } else if (pl === PRODUCT_LINE) {
      updates = await resolveUpdatesState(this.stripe, session);
    }

    return {
      allowed: true,
      reason: session.payment_status,
      edition: asset.edition,
      session: { metadata: meta, created: session.created, mode: session.mode },
      baseLine: resolvedBaseLine,
      updates,
      subscriptionId: session.subscription && (typeof session.subscription === "string"
        ? session.subscription : session.subscription.id),
    };
  }

  async disputesCleared(paymentIntentId) {
    return disputesCleared(this.stripe, paymentIntentId);
  }
}

module.exports = { StripeSessionEntitlements };