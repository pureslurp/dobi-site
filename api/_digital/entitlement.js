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

const LAPSED_SUBSCRIPTION_STATUSES = new Set(["past_due", "canceled", "unpaid"]);

function updatesPriceId() {
  const id = process.env[updatesPriceEnv()];
  return typeof id === "string" && id.startsWith("price_") ? id : null;
}

function subscriptionMetadataVoid(sub) {
  const m = (sub && sub.metadata) || {};
  return m.updates_void != null && m.updates_void !== "";
}

function isUpdatesInvoiceLine(line, priceId) {
  if (!line || typeof line !== "object" || !priceId) return false;
  const priceRef = line.pricing && line.pricing.price_details && line.pricing.price_details.price;
  const linePrice = typeof priceRef === "string" ? priceRef : priceRef && priceRef.id;
  return linePrice === priceId;
}

function updatesLinesOnInvoice(invoice, priceId) {
  const lines = (invoice && invoice.lines && invoice.lines.data) || [];
  return lines.filter((line) => isUpdatesInvoiceLine(line, priceId));
}

function updatesLineOnInvoice(invoice, priceId) {
  const matches = updatesLinesOnInvoice(invoice, priceId);
  return matches[0] || null;
}

function lineAmountCents(raw) {
  if (raw == null) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

function updatesLineSignedNetCents(line) {
  if (!line) return 0;
  const amount = lineAmountCents(line.amount);
  const discounts = (line.discount_amounts || []).reduce(
    (sum, d) => sum + lineAmountCents(d.amount), 0
  );
  return amount - discounts;
}

function invoiceUpdatesNetCents(updatesLines) {
  let sum = 0;
  for (const line of updatesLines) sum += updatesLineSignedNetCents(line);
  return Math.max(0, sum);
}

/** @deprecated use invoiceUpdatesNetCents; kept for tests */
function updatesLineNetAmountCents(line) {
  return Math.max(0, updatesLineSignedNetCents(line));
}

function creditNoteLineNetCents(cnl) {
  if (!cnl) return 0;
  const gross = cnl.amount != null ? lineAmountCents(cnl.amount) : lineAmountCents(cnl.unit_amount);
  const discounts = (cnl.discount_amounts || []).reduce(
    (sum, d) => sum + lineAmountCents(d.amount), 0
  );
  return Math.max(0, gross - discounts);
}

function entireInvoiceIsUpdatesPrice(invoice, priceId) {
  const linesObj = invoice && invoice.lines;
  const allLines = (linesObj && linesObj.data) || [];
  if (!allLines.length) return false;
  if (linesObj && linesObj.has_more) return false;
  return allLines.every((line) => isUpdatesInvoiceLine(line, priceId));
}

const CREDIT_NOTE_LIST_MAX = 100;
const CREDIT_NOTE_PAGE_MAX = 10;

async function listAllCreditNotes(stripe, invoiceId) {
  if (!invoiceId || typeof stripe.creditNotes?.list !== "function") return [];
  const out = [];
  let startingAfter;
  let pages = 0;
  for (;;) {
    const params = { invoice: invoiceId, limit: 20 };
    if (startingAfter) params.starting_after = startingAfter;
    const page = await stripe.creditNotes.list(params);
    const data = (page && page.data) || [];
    out.push(...data);
    pages += 1;
    if (!page || !page.has_more || !data.length) break;
    const next = data[data.length - 1] && data[data.length - 1].id;
    if (!next || next === startingAfter || out.length >= CREDIT_NOTE_LIST_MAX || pages >= CREDIT_NOTE_PAGE_MAX) {
      break;
    }
    startingAfter = next;
  }
  return out;
}

function invoiceLineItemRef(cnl) {
  const raw = cnl && (cnl.invoice_line_item != null ? cnl.invoice_line_item : cnl.invoice_line_item_id);
  if (raw == null || raw === "") return null;
  if (typeof raw === "object" && raw.id) return raw.id;
  if (typeof raw === "string") return raw;
  return null;
}

function creditNoteLinesForInvoiceLine(creditNote, lineItemId) {
  if (!lineItemId) return [];
  const lines = (creditNote.lines && creditNote.lines.data) || creditNote.lines || [];
  const out = [];
  for (const cnl of lines) {
    const ref = invoiceLineItemRef(cnl);
    if (!ref || ref !== lineItemId) continue;
    out.push(cnl);
  }
  return out;
}

function creditNoteCentsForInvoiceLineFromNotes(notes, lineItemId) {
  let total = 0;
  for (const cn of notes) {
    if (cn.status !== "issued") continue;
    for (const cnl of creditNoteLinesForInvoiceLine(cn, lineItemId)) {
      total += creditNoteLineNetCents(cnl);
    }
  }
  return total;
}

function creditedCentsFromNotes(notes, updatesLines) {
  let fromNotes = 0;
  for (const cn of notes) {
    if (cn.status !== "issued") continue;
    for (const line of updatesLines) {
      for (const cnl of creditNoteLinesForInvoiceLine(cn, line.id)) {
        fromNotes += creditNoteLineNetCents(cnl);
      }
    }
  }
  return fromNotes;
}

async function updatesLinePeriodEndIso(stripe, invoice, priceId, creditNotes) {
  const notes = creditNotes || await listAllCreditNotes(stripe, invoice.id);
  const matches = updatesLinesOnInvoice(invoice, priceId);
  let maxEnd = null;
  for (const line of matches) {
    const lineNet = Math.max(0, updatesLineSignedNetCents(line));
    const creditedOnLine = creditNoteCentsForInvoiceLineFromNotes(notes, line.id);
    if (lineNet <= creditedOnLine) continue;
    if (!line.period || line.period.end == null) continue;
    const end = Number(line.period.end);
    if (!Number.isFinite(end)) continue;
    if (maxEnd == null || end > maxEnd) maxEnd = end;
  }
  if (maxEnd == null) return null;
  return new Date(maxEnd * 1000).toISOString();
}

async function creditedCentsOnUpdatesInvoice(stripe, invoice, priceId, creditNotes) {
  const updatesLines = updatesLinesOnInvoice(invoice, priceId);
  if (!updatesLines.length || !invoice) return 0;
  const notes = creditNotes || await listAllCreditNotes(stripe, invoice.id);
  const fromNotes = creditedCentsFromNotes(notes, updatesLines);
  const net = invoiceUpdatesNetCents(updatesLines);
  let fromRefunds = 0;
  if (entireInvoiceIsUpdatesPrice(invoice, priceId) && fromNotes < net) {
    const piId = await paymentIntentIdFromInvoice(stripe, invoice.id);
    if (piId) {
      const charge = await chargeFromPaymentIntent(stripe, piId);
      if (charge && typeof charge === "object") {
        fromRefunds = lineAmountCents(charge.amount_refunded);
      }
    }
  }
  return Math.max(fromNotes, fromRefunds);
}

async function isUpdatesLineCovered(stripe, invoice, priceId) {
  const lines = updatesLinesOnInvoice(invoice, priceId);
  if (!lines.length) return null;
  const net = invoiceUpdatesNetCents(lines);
  if (net <= 0) return true;
  const notes = await listAllCreditNotes(stripe, invoice.id);
  const credited = await creditedCentsOnUpdatesInvoice(stripe, invoice, priceId, notes);
  return credited >= net;
}

async function listSubscriptionInvoices(stripe, subscriptionId, { status } = {}) {
  const params = { subscription: subscriptionId, limit: 20 };
  if (status) params.status = status;
  const listed = await stripe.invoices.list(params);
  return ((listed && listed.data) || []).slice().sort(
    (a, b) => (Number(b.created) || 0) - (Number(a.created) || 0)
  );
}

async function newestPaidUncoveredUpdatesPeriodEnd(stripe, subscriptionId, priceId) {
  const paid = await listSubscriptionInvoices(stripe, subscriptionId, { status: "paid" });
  for (const inv of paid) {
    if (!updatesLinesOnInvoice(inv, priceId).length) continue;
    const notes = await listAllCreditNotes(stripe, inv.id);
    const lines = updatesLinesOnInvoice(inv, priceId);
    const net = invoiceUpdatesNetCents(lines);
    const credited = await creditedCentsOnUpdatesInvoice(stripe, inv, priceId, notes);
    const covered = credited >= net;
    if (!covered) {
      return updatesLinePeriodEndIso(stripe, inv, priceId, notes);
    }
  }
  return null;
}

async function updatesStateFromSubscription(stripe, subscription, priceId) {
  if (!subscription || !subscription.id || !priceId) return { state: "none" };
  const invoices = await listSubscriptionInvoices(stripe, subscription.id);
  const latest = invoices[0] || null;
  const paidInvoices = invoices.filter((inv) => inv.status === "paid");
  if (!paidInvoices.length) return { state: "none" };

  const status = subscription.status;
  if (status === "active" || status === "trialing") {
    if (!latest || latest.status !== "paid") {
      const paidThrough = await newestPaidUncoveredUpdatesPeriodEnd(stripe, subscription.id, priceId);
      if (!paidThrough) return { state: "none" };
      return { state: "lapsed", paidThrough, subscriptionId: subscription.id };
    }
    if (!updatesLinesOnInvoice(latest, priceId).length) {
      const paidThrough = await newestPaidUncoveredUpdatesPeriodEnd(stripe, subscription.id, priceId);
      if (!paidThrough) return { state: "none" };
      return { state: "lapsed", paidThrough, subscriptionId: subscription.id };
    }
    const latestCovered = await isUpdatesLineCovered(stripe, latest, priceId);
    if (latestCovered === true) {
      const paidThrough = await newestPaidUncoveredUpdatesPeriodEnd(stripe, subscription.id, priceId);
      if (!paidThrough) return { state: "none" };
      return { state: "lapsed", paidThrough, subscriptionId: subscription.id };
    }
    if (latestCovered === false) {
      return { state: "active", subscriptionId: subscription.id };
    }
    return { state: "none" };
  }

  if (LAPSED_SUBSCRIPTION_STATUSES.has(status)) {
    const paidThrough = await newestPaidUncoveredUpdatesPeriodEnd(stripe, subscription.id, priceId);
    if (!paidThrough) return { state: "none" };
    return { state: "lapsed", paidThrough, subscriptionId: subscription.id };
  }
  return { state: "none" };
}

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
  if (!priceId) return none;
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
  return updatesStateFromSubscription(stripe, subscription, priceId);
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
  if (!charge || typeof charge !== "object") return DENY("unavailable");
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
    if (!flagOn) {
      if (pl !== PRODUCT_LINE) return DENY("not_digital");
    } else if (pl !== PRODUCT_LINE && pl !== UPDATES_PRODUCT_LINE) {
      return DENY("not_digital");
    }
    if (pl === PRODUCT_LINE && meta.edition !== asset.edition) return DENY("wrong_edition");
    if (flagOn && pl === UPDATES_PRODUCT_LINE && meta.edition !== asset.edition) {
      return DENY("wrong_edition");
    }
    if (session.status !== "complete") return DENY("incomplete");
    if (!PAID_STATUSES.includes(session.payment_status)) return DENY("unpaid");

    if (pl === PRODUCT_LINE) {
      const baseDeny = await baseChargeCheck(this.stripe, session, meta);
      if (baseDeny) return baseDeny;
    } else if (flagOn) {
      const ownerDeny = await ownerBaseChargeCheck(this.stripe, meta);
      if (ownerDeny) return ownerDeny;
    }

    const resolvedBaseLine = flagOn && pl === UPDATES_PRODUCT_LINE && meta.base_line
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
  updatesLinesOnInvoice,
  updatesLinePeriodEndIso,
  isUpdatesInvoiceLine,
  isUpdatesLineCovered,
  creditedCentsOnUpdatesInvoice,
  creditNoteLineNetCents,
  invoiceUpdatesNetCents,
  updatesLineSignedNetCents,
  entireInvoiceIsUpdatesPrice,
  listAllCreditNotes,
  pickUpdatesSubscription,
  collectUpdatesSubscriptionCandidates,
  updatesStateFromSubscription,
};