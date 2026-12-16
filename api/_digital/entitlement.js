/**
 * Download-time entitlement check.
 */
const {
  PRODUCT_LINE,
  PAID_STATUSES,
  GRANDFATHER_LINE,
  UPDATES_LAUNCHED_AT,
  isEdition,
  updatesEnabled,
} = require("./digital-config");
const { effectiveBaseLine } = require("./releases");
const {
  UPDATES_PRODUCT_LINE,
  updatesPriceEnv,
  paymentIntentIdFromInvoice,
  chargeFromPaymentIntent,
  chargeDenyReason,
  disputesCleared,
} = require("./updates-checkout");

const DENY = (reason) => ({ allowed: false, reason });

function updatesPriceId() {
  const id = process.env[updatesPriceEnv()];
  return typeof id === "string" && id.startsWith("price_") ? id : null;
}

function subscriptionMetadataVoid(sub) {
  const m = (sub && sub.metadata) || {};
  return m.updates_void != null && m.updates_void !== "";
}

function isUpdatesInvoiceLine(line, priceId) {
  if (!line || typeof line !== "object") return false;
  const priceRef = line.pricing && line.pricing.price_details && line.pricing.price_details.price;
  const linePrice = typeof priceRef === "string" ? priceRef : priceRef && priceRef.id;
  if (priceId && linePrice === priceId) return true;
  const meta = line.metadata || {};
  return meta.product_line === UPDATES_PRODUCT_LINE;
}

function updatesLineOnInvoice(invoice, priceId) {
  const lines = (invoice && invoice.lines && invoice.lines.data) || [];
  for (const line of lines) {
    if (isUpdatesInvoiceLine(line, priceId)) return line;
  }
  return null;
}

function updatesLinePeriodEndIso(invoice, priceId) {
  const line = updatesLineOnInvoice(invoice, priceId);
  if (!line || !line.period || line.period.end == null) return null;
  return new Date(line.period.end * 1000).toISOString();
}

function updatesLineNetAmountCents(line) {
  if (!line) return 0;
  const amount = Number(line.amount) || 0;
  const discounts = (line.discount_amounts || []).reduce(
    (sum, d) => sum + (Number(d.amount) || 0), 0
  );
  return Math.max(0, amount - discounts);
}

async function firstPaidInvoice(stripe, subscriptionId) {
  const listed = await stripe.invoices.list({
    subscription: subscriptionId,
    status: "paid",
    limit: 20,
  });
  const data = (listed && listed.data) || [];
  if (!data.length) return null;
  return data.reduce((earliest, inv) => {
    if (!earliest) return inv;
    const a = Number(earliest.created) || 0;
    const b = Number(inv.created) || 0;
    return b < a ? inv : earliest;
  }, null);
}

async function updatesSubscriptionCredited(stripe, subscription, priceId) {
  const inv = await firstPaidInvoice(stripe, subscription.id);
  if (!inv) return false;
  const line = updatesLineOnInvoice(inv, priceId);
  if (!line) return false;
  const net = updatesLineNetAmountCents(line);
  if (net <= 0) return false;
  const piId = await paymentIntentIdFromInvoice(stripe, inv.id);
  if (piId) {
    const charge = await chargeFromPaymentIntent(stripe, piId);
    if (charge && typeof charge === "object") {
      const refunded = Number(charge.amount_refunded) || 0;
      if (refunded >= net) return true;
    }
  }
  if (typeof stripe.creditNotes?.list === "function") {
    const notes = await stripe.creditNotes.list({ invoice: inv.id, limit: 10 });
    const total = ((notes && notes.data) || []).reduce(
      (sum, cn) => sum + (Number(cn.amount) || Number(cn.total) || 0), 0
    );
    if (total >= net) return true;
  }
  return false;
}

async function latestPaidThroughFromInvoices(stripe, subscriptionId, priceId) {
  const listed = await stripe.invoices.list({
    subscription: subscriptionId,
    status: "paid",
    limit: 20,
  });
  const data = ((listed && listed.data) || []).slice().sort(
    (a, b) => (Number(b.created) || 0) - (Number(a.created) || 0)
  );
  for (const inv of data) {
    const end = updatesLinePeriodEndIso(inv, priceId);
    if (end) return end;
  }
  return null;
}

const LAPSED_SUBSCRIPTION_STATUSES = new Set(["past_due", "canceled", "unpaid"]);

function collectUpdatesSubscriptionCandidates(listed, session) {
  const data = (listed && listed.data) || [];
  const candidates = [];
  for (const sub of data) {
    if (subscriptionMetadataVoid(sub)) continue;
    const sm = sub.metadata || {};
    if (sm.product_line === UPDATES_PRODUCT_LINE) {
      candidates.push(sub);
      continue;
    }
    if (session.mode !== "subscription") continue;
    const subRef = session.subscription;
    const subId = typeof subRef === "string" ? subRef : subRef && subRef.id;
    if (subId && sub.id === subId) {
      candidates.push(sub);
    } else if (sm.product_line === PRODUCT_LINE && sm.owner_kind === "combined") {
      candidates.push(sub);
    }
  }
  return candidates;
}

function pickUpdatesSubscription(listed, session) {
  const candidates = collectUpdatesSubscriptionCandidates(listed, session);
  if (!candidates.length) return null;
  const byNewest = (a, b) => (Number(b.created) || 0) - (Number(a.created) || 0);
  const active = candidates
    .filter((s) => s.status === "active" || s.status === "trialing")
    .sort(byNewest);
  if (active.length) return active[0];
  const lapsed = candidates
    .filter((s) => LAPSED_SUBSCRIPTION_STATUSES.has(s.status))
    .sort(byNewest);
  if (lapsed.length) return lapsed[0];
  return null;
}

/**
 * @returns {{ state: "none" } | { state: "active", subscriptionId: string }
 *            | { state: "lapsed", paidThrough: string, subscriptionId: string }}
 */
async function resolveUpdatesState(stripe, session) {
  const none = { state: "none" };
  const priceId = updatesPriceId();
  const customerId = typeof session.customer === "string"
    ? session.customer
    : session.customer && session.customer.id;

  let subscription = null;
  const subRef = session.subscription;
  if (subRef) {
    const subId = typeof subRef === "string" ? subRef : subRef.id;
    if (subId) {
      subscription = await stripe.subscriptions.retrieve(subId);
    }
  }
  if (!subscription && customerId) {
    const listed = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
    subscription = pickUpdatesSubscription(listed, session);
  }
  if (!subscription || !subscription.id) return none;
  if (subscriptionMetadataVoid(subscription)) return none;
  if (priceId && await updatesSubscriptionCredited(stripe, subscription, priceId)) return none;

  const status = subscription.status;
  if (status === "active" || status === "trialing") {
    return { state: "active", subscriptionId: subscription.id };
  }
  if (status === "past_due" || status === "canceled" || status === "unpaid") {
    if (!priceId) return none;
    const paidThrough = await latestPaidThroughFromInvoices(stripe, subscription.id, priceId);
    if (!paidThrough) return none;
    return { state: "lapsed", paidThrough, subscriptionId: subscription.id };
  }
  return none;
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
    if (!invoiceId) return DENY("unavailable");
    const piId = await paymentIntentIdFromInvoice(stripe, invoiceId);
    if (!piId) return DENY("unavailable");
    const charge = await chargeFromPaymentIntent(stripe, piId);
    if (!charge || typeof charge !== "object") return DENY("unavailable");
    const deny = await chargeDenyReason(stripe, charge, piId);
    if (deny) return DENY(deny);
    return null;
  }
  return DENY("unsupported_mode");
}

async function ownerBaseChargeCheck(stripe, meta) {
  const ownerPi = meta.owner_pi;
  if (!ownerPi) return DENY("unavailable");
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
    const flagOn = updatesEnabled();
    try {
      session = await this.stripe.checkout.sessions.retrieve(subject.id, {
        expand: flagOn
          ? ["payment_intent.latest_charge", "subscription"]
          : ["payment_intent.latest_charge"],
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
    let subscriptionId;
    if (flagOn) {
      const resolved = await resolveUpdatesState(this.stripe, session);
      updates = resolved.state === "none"
        ? { state: "none" }
        : { state: resolved.state, ...(resolved.paidThrough ? { paidThrough: resolved.paidThrough } : {}) };
      subscriptionId = resolved.subscriptionId;
    }

    return {
      allowed: true,
      reason: session.payment_status,
      edition: asset.edition,
      session: { metadata: meta, created: session.created, mode: session.mode },
      baseLine: resolvedBaseLine,
      updates,
      subscriptionId: subscriptionId || undefined,
    };
  }

  async disputesCleared(paymentIntentId) {
    return disputesCleared(this.stripe, paymentIntentId);
  }
}

module.exports = {
  StripeSessionEntitlements,
  resolveUpdatesState,
  updatesLineOnInvoice,
  updatesLinePeriodEndIso,
  isUpdatesInvoiceLine,
  pickUpdatesSubscription,
  collectUpdatesSubscriptionCandidates,
};