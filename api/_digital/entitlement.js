/**
 * Download-time entitlement check. The app never checks anything at runtime;
 * this only decides whether /download may mint a file URL.
 *
 * Interface (stable across phases):
 *   check({ subject, asset }) -> Promise<{ allowed, reason, edition? }>
 *     subject: { type: "checkout_session", id: "cs_..." }
 *              (Phase 2 adds { type: "customer", id: "cus_..." })
 *     asset:   { kind: "base", edition: "mac" | "mac-ssd" | "windows" | "windows-ssd" }
 *              (Phase 2 adds { kind: "pack" | "model", id, releasedAt, requires })
 *
 * Phase 1 (StripeSessionEntitlements): Stripe is the record. The Checkout
 * Session must be complete, paid (or $0 via a 100%-off promo), digital, for
 * that edition, and its charge must not be fully refunded. A disputed charge
 * is blocked until every dispute on it is won (Stripe leaves
 * charge.disputed=true after a win, so the disputes are looked up).
 *
 * Phase 2 swaps in a store-backed implementation (entitlements +
 * entitlement_periods tables written by the webhooks) behind the same check().
 */
const {
  PRODUCT_LINE, PAID_STATUSES, CLEARED_DISPUTE_STATUSES, isEdition,
} = require("./digital-config");

const DENY = (reason) => ({ allowed: false, reason });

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
        expand: ["payment_intent.latest_charge"],
      });
    } catch (err) {
      if (err && (err.statusCode === 404 || err.code === "resource_missing")) {
        return DENY("not_found");
      }
      throw err;
    }
    const meta = (session && session.metadata) || {};
    if (meta.product_line !== PRODUCT_LINE) return DENY("not_digital");
    if (meta.edition !== asset.edition) return DENY("wrong_edition");
    if (session.status !== "complete") return DENY("incomplete");
    if (!PAID_STATUSES.includes(session.payment_status)) return DENY("unpaid");
    const pi = session.payment_intent;
    const charge = pi && typeof pi === "object" ? pi.latest_charge : null;
    if (charge && typeof charge === "object") {
      if (charge.refunded) return DENY("refunded");
      if (charge.disputed && !(await this.disputesCleared(pi.id))) return DENY("disputed");
    }
    return {
      allowed: true,
      reason: session.payment_status,
      edition: asset.edition,
      session: { metadata: meta, created: session.created },
    };
  }

  async disputesCleared(paymentIntentId) {
    if (!paymentIntentId) return false;
    const list = await this.stripe.disputes.list({ payment_intent: paymentIntentId, limit: 10 });
    const disputes = (list && list.data) || [];
    if (!disputes.length || (list && list.has_more)) return false;
    return disputes.every((d) => CLEARED_DISPUTE_STATUSES.includes(d.status));
  }
}

module.exports = { StripeSessionEntitlements };
