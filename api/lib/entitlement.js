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
 * Session must be paid, digital, for that edition, and its charge must not be
 * fully refunded or disputed.
 *
 * Phase 2 swaps in a store-backed implementation (entitlements +
 * entitlement_periods tables written by the webhooks) behind the same check().
 */
const { PRODUCT_LINE, isEdition } = require("./digital-config");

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
    if (session.payment_status !== "paid") return DENY("unpaid");
    const pi = session.payment_intent;
    const charge = pi && typeof pi === "object" ? pi.latest_charge : null;
    if (charge && typeof charge === "object") {
      if (charge.refunded) return DENY("refunded");
      if (charge.disputed) return DENY("disputed");
    }
    return { allowed: true, reason: "paid", edition: asset.edition };
  }
}

module.exports = { StripeSessionEntitlements };
