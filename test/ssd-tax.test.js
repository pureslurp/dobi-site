/**
 * SSD checkout sales tax (Stripe Tax). Mocked Stripe only: never touches the
 * network, live Stripe, or /api/create-embedded-session over HTTP.
 */
const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const {
  SHIPPING_TAX_CODE,
  buildShippingOptionsForZone,
  buildDummyShippingOptions,
} = require("../api/_lib/checkout-shipping");
const createEmbedded = require("../api/create-embedded-session");
const updateShipping = require("../api/update-checkout-shipping");

const ENV_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_PRICE_SSD_MAC", "STRIPE_PRICE_SSD_WINDOWS", "SITE_URL", "VERCEL_ENV"];
let savedEnv;
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  process.env.STRIPE_PRICE_SSD_MAC = "price_ssd_mac";
  process.env.STRIPE_PRICE_SSD_WINDOWS = "price_ssd_win";
  process.env.SITE_URL = "https://example.test";
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
    end(b) { this.body = b; return this; },
  };
}

function fakeStripe({ existingMetadata = {} } = {}) {
  const calls = { ctor: [], create: [], retrieve: [], update: [] };
  class FakeStripe {
    constructor(key, opts) {
      calls.ctor.push({ key, opts });
      this.checkout = {
        sessions: {
          create: async (p) => { calls.create.push(p); return { id: "cs_test_1", client_secret: "cs_test_1_secret_x" }; },
          retrieve: async (id) => { calls.retrieve.push(id); return { id, metadata: existingMetadata }; },
          update: async (id, p) => { calls.update.push({ id, p }); return { id }; },
        },
      };
    }
  }
  return { FakeStripe, calls };
}

function assertTaxedShippingRate(opt) {
  const r = opt.shipping_rate_data;
  assert.strictEqual(r.tax_behavior, "exclusive");
  assert.strictEqual(r.tax_code, "txcd_92010001");
}

describe("SSD checkout: Stripe Tax", () => {
  test("shipping tax code is txcd_92010001 (Shipping)", () => {
    assert.strictEqual(SHIPPING_TAX_CODE, "txcd_92010001");
  });

  test("placeholder and every zone rate are tax-exclusive with the shipping tax code", () => {
    buildDummyShippingOptions().forEach(assertTaxedShippingRate);
    for (const zone of [1, 2, 3, 4]) {
      const opts = buildShippingOptionsForZone(zone);
      assert.strictEqual(opts.length, 1);
      assertTaxedShippingRate(opts[0]);
      assert.ok(opts[0].shipping_rate_data.fixed_amount.amount > 0);
    }
  });

  test("session params turn on automatic tax and collect billing + shipping address", () => {
    const p = createEmbedded.buildSessionParams("mac", "price_ssd_mac", "https://example.test");
    assert.deepStrictEqual(p.automatic_tax, { enabled: true });
    assert.strictEqual(p.billing_address_collection, "required");
    assert.strictEqual(p.customer_creation, "always");
    assert.deepStrictEqual(p.shipping_address_collection, { allowed_countries: ["US"] });
    assert.strictEqual(p.ui_mode, "form");
    assert.strictEqual(p.mode, "payment");
    // Keep the env Price (its Product carries the SSD tax code); no inline price_data.
    assert.deepStrictEqual(p.line_items, [{ price: "price_ssd_mac", quantity: 1 }]);
    p.shipping_options.forEach(assertTaxedShippingRate);
    assert.deepStrictEqual(p.metadata, { platform: "mac" });
    assert.strictEqual(p.return_url, "https://example.test/order-success.html?session_id={CHECKOUT_SESSION_ID}");
  });

  test("create handler sends the taxed params with the env price per platform", async () => {
    for (const [platform, price] of [["mac", "price_ssd_mac"], ["windows", "price_ssd_win"]]) {
      const { FakeStripe, calls } = fakeStripe();
      const res = mockRes();
      await createEmbedded.makeHandler(FakeStripe)({ method: "POST", body: { platform }, headers: {} }, res);
      assert.strictEqual(res.statusCode, 200);
      assert.strictEqual(res.body.clientSecret, "cs_test_1_secret_x");
      assert.strictEqual(calls.ctor[0].opts.apiVersion, "2026-03-25.dahlia");
      assert.strictEqual(calls.create.length, 1);
      const p = calls.create[0];
      assert.deepStrictEqual(p.automatic_tax, { enabled: true });
      assert.strictEqual(p.line_items[0].price, price);
      assert.deepStrictEqual(p.metadata, { platform });
    }
  });

  test("a friend code on the physical SSD is ignored and never looked up", async () => {
    for (const platform of ["mac", "windows"]) {
      const promoCalls = [];
      const { FakeStripe, calls } = fakeStripe();
      class SpyStripe extends FakeStripe {
        constructor(key, opts) {
          super(key, opts);
          this.promotionCodes = {
            list: async (params) => { promoCalls.push(params); return { data: [{ id: "promo_should_not_run" }] }; },
          };
          this.coupons = { retrieve: async () => { throw new Error("coupon lookup"); } };
        }
      }
      const res = mockRes();
      await createEmbedded.makeHandler(SpyStripe)({
        method: "POST",
        body: { platform, code: "FRIENDS" },
        headers: {},
      }, res);
      assert.strictEqual(res.statusCode, 200, platform);
      assert.strictEqual(res.body.clientSecret, "cs_test_1_secret_x");
      assert.doesNotMatch(JSON.stringify(res.body), /FRIENDS|promo_/);
      assert.strictEqual(promoCalls.length, 0, platform);
      assert.strictEqual(calls.create.length, 1, platform);
      const p = calls.create[0];
      assert.strictEqual(p.discounts, undefined, platform);
      assert.strictEqual(p.allow_promotion_codes, undefined, platform);
      assert.strictEqual(p.billing_address_collection, "required");
      assert.deepStrictEqual(p.automatic_tax, { enabled: true });
      assert.strictEqual(p.line_items[0].price, platform === "mac" ? "price_ssd_mac" : "price_ssd_win");
    }
  });

  test("create handler rejects bad platform without calling Stripe", async () => {
    const { FakeStripe, calls } = fakeStripe();
    const res = mockRes();
    await createEmbedded.makeHandler(FakeStripe)({ method: "POST", body: { platform: "linux" }, headers: {} }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(calls.create.length, 0);
  });

  test("shipping update keeps zone pricing and sends taxed rates", async () => {
    const { FakeStripe, calls } = fakeStripe({ existingMetadata: { platform: "mac" } });
    const res = mockRes();
    await updateShipping.makeHandler(FakeStripe)({
      method: "POST",
      headers: {},
      body: {
        checkout_session_id: "cs_test_1",
        shipping_details: { name: "T", address: { line1: "1 Main", city: "Royal Oak", state: "MI", postal_code: "48067", country: "US" } },
      },
    }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, { ok: true });
    assert.strictEqual(calls.update.length, 1);
    const { id, p } = calls.update[0];
    assert.strictEqual(id, "cs_test_1");
    assert.strictEqual(p.shipping_options.length, 1);
    assertTaxedShippingRate(p.shipping_options[0]);
    assert.strictEqual(p.shipping_options[0].shipping_rate_data.fixed_amount.amount, 699);
    assert.deepStrictEqual(p.metadata, { platform: "mac", quoted_zip: "48067", shipping_zone: "1" });
  });

  test("shipping update still refuses non-US addresses", async () => {
    const { FakeStripe, calls } = fakeStripe();
    const res = mockRes();
    await updateShipping.makeHandler(FakeStripe)({
      method: "POST", headers: {},
      body: { checkout_session_id: "cs_test_1", shipping_details: { address: { postal_code: "M5V 2T6", country: "CA" } } },
    }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(calls.update.length, 0);
  });
});

describe("SSD sales tax copy", () => {
  const root = path.join(__dirname, "..");
  const index = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const checkout = fs.readFileSync(path.join(root, "checkout.html"), "utf8");

  test("SSD price note says plus shipping and plus sales tax", () => {
    assert.ok(index.includes('<p class="pnote">One-time purchase • Plus shipping • Plus sales tax</p>'));
    assert.ok(index.includes('"description": "1 TB Portable SSD. One-time purchase. Plus shipping and sales tax."'));
  });

  test("SSD checkout subtitle mentions sales tax", () => {
    assert.match(checkout, /Ground shipping is calculated from your ZIP code, and sales tax from your shipping address\./);
  });
});
