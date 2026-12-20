/**
 * Digital editions (Phase 1). Every Stripe and R2 call is a fake: nothing here
 * touches the network, live Stripe, or /api/create-embedded-session.
 */
const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

// No network from this file: any fetch (e.g. the FormSubmit error reporter)
// fails the test instead of leaving the process.
const fetchCalls = [];
globalThis.fetch = async (url) => { fetchCalls.push(String(url)); throw new Error("network disabled in tests"); };

const config = require("../api/_digital/digital-config");
const { lineOf } = require("../api/_digital/releases");
const { linkToken, verifyLink } = require("../api/_digital/link-token");
const { presignUrl, presignR2Get } = require("../api/_digital/r2-presign");
const { StripeSessionEntitlements } = require("../api/_digital/entitlement");
const digitalSession = require("../api/create-digital-session");
const download = require("../api/download");

const ENV_KEYS = [
  "VERCEL_ENV", "DIGITAL_CHECKOUT_ENABLED", "STRIPE_SECRET_KEY", "SITE_URL",
  "STRIPE_PRICE_DIGITAL_MAC", "STRIPE_PRICE_DIGITAL_MAC_SSD",
  "STRIPE_PRICE_DIGITAL_WINDOWS", "STRIPE_PRICE_DIGITAL_WINDOWS_SSD",
  "DOWNLOAD_LINK_SECRET", "R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY", "R2_BUCKET",
];
let savedEnv;
beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

function mockRes() {
  return {
    statusCode: 200, headers: {}, body: undefined, ended: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.ended = true; return this; },
    end(b) { this.body = b; this.ended = true; return this; },
  };
}

function fakeStripeCtor({ createResult, retrieveResult, retrieveError, disputes, disputesError, promoList, promoError, coupons } = {}) {
  const calls = { ctor: [], create: [], retrieve: [], disputes: [], promos: [], coupons: [] };
  class FakeStripe {
    constructor(key, opts) {
      calls.ctor.push({ key, opts });
      this.checkout = {
        sessions: {
          create: async (params) => { calls.create.push(params); return createResult || { client_secret: "cs_test_x_secret_y" }; },
          retrieve: async (id, opts) => {
            calls.retrieve.push({ id, opts });
            if (retrieveError) throw retrieveError;
            return retrieveResult;
          },
        },
      };
      this.promotionCodes = {
        list: async (params) => {
          calls.promos.push(params);
          if (promoError) throw promoError;
          return promoList || { data: [] };
        },
      };
      this.coupons = {
        retrieve: async (id) => {
          calls.coupons.push(id);
          const table = coupons || {};
          if (Object.prototype.hasOwnProperty.call(table, id)) return table[id];
          throw Object.assign(new Error("missing coupon"), { code: "resource_missing" });
        },
      };
      this.disputes = {
        list: async (params) => {
          calls.disputes.push(params);
          if (disputesError) throw disputesError;
          return disputes || { data: [], has_more: false };
        },
      };
    }
  }
  return { FakeStripe, calls };
}

function withLog(fn) {
  const logged = [];
  const orig = console.error;
  console.error = (...a) => { logged.push(a.join(" ")); };
  return Promise.resolve()
    .then(fn)
    .finally(() => { console.error = orig; })
    .then(() => logged);
}

const VALID_COUPON = { id: "coupon_ok", valid: true, percent_off: 100, max_redemptions: null, times_redeemed: 0 };

function promoWithCoupon(coupon, extra) {
  return Object.assign({
    id: "promo_ok",
    active: true,
    times_redeemed: 0,
    max_redemptions: null,
    expires_at: null,
    coupon: coupon,
  }, extra || {});
}

function setDigitalEnv() {
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  process.env.SITE_URL = "https://www.dobi.guide";
  process.env.STRIPE_PRICE_DIGITAL_MAC = "price_mac";
  process.env.STRIPE_PRICE_DIGITAL_MAC_SSD = "price_macssd";
  process.env.STRIPE_PRICE_DIGITAL_WINDOWS = "price_win";
  process.env.STRIPE_PRICE_DIGITAL_WINDOWS_SSD = "price_winssd";
}

// ---------------------------------------------------------------- config
describe("digital config", () => {
  test("four editions with bind_to matching the app's license modes", () => {
    assert.deepStrictEqual(
      Object.fromEntries(Object.entries(config.EDITIONS).map(([k, v]) => [k, v.bindTo])),
      { mac: "machine", "mac-ssd": "drive", windows: "machine", "windows-ssd": "drive" }
    );
  });
  test("single config points", () => {
    assert.deepStrictEqual(config.ALLOWED_COUNTRIES, ["US"]);
    assert.strictEqual(config.ALLOW_PROMOTION_CODES, false);
    assert.strictEqual(config.LINK_TTL_DAYS, 30);
    assert.ok(config.PRESIGN_TTL_SECONDS <= 7 * 24 * 3600);
  });
  test("CURRENT_RELEASE comes from the manifest", () => {
    const manifest = require("../api/_digital/releases.json");
    assert.strictEqual(config.CURRENT_RELEASE, manifest.current);
    assert.strictEqual(config.GRANDFATHER_LINE, manifest.grandfather_line);
    assert.strictEqual("objectKey" in config.EDITIONS.mac, false);
  });
  test("production gate", () => {
    assert.strictEqual(config.digitalCheckoutEnabled({ VERCEL_ENV: "production" }), false);
    assert.strictEqual(config.digitalCheckoutEnabled({ VERCEL_ENV: "production", DIGITAL_CHECKOUT_ENABLED: "true" }), false);
    assert.strictEqual(config.digitalCheckoutEnabled({ VERCEL_ENV: "production", DIGITAL_CHECKOUT_ENABLED: "1" }), true);
    assert.strictEqual(config.digitalCheckoutEnabled({ VERCEL_ENV: "preview" }), true);
    assert.strictEqual(config.digitalCheckoutEnabled({}), true);
  });
});

// ---------------------------------------------------------------- session
describe("POST /api/create-digital-session", () => {
  test("404 in production unless DIGITAL_CHECKOUT_ENABLED=1, without touching Stripe", async () => {
    setDigitalEnv();
    process.env.VERCEL_ENV = "production";
    const { FakeStripe, calls } = fakeStripeCtor();
    const res = mockRes();
    await digitalSession.makeHandler(FakeStripe)({ method: "POST", body: { edition: "mac" }, headers: {} }, res);
    assert.strictEqual(res.statusCode, 404);
    assert.strictEqual(calls.ctor.length, 0);
    assert.strictEqual(calls.create.length, 0);
  });

  test("production with the flag on creates a session", async () => {
    setDigitalEnv();
    process.env.VERCEL_ENV = "production";
    process.env.DIGITAL_CHECKOUT_ENABLED = "1";
    const { FakeStripe, calls } = fakeStripeCtor();
    const res = mockRes();
    await digitalSession.makeHandler(FakeStripe)({ method: "POST", body: { edition: "mac" }, headers: {} }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(calls.create.length, 1);
  });

  for (const [edition, priceId, bindTo] of [
    ["mac", "price_mac", "machine"], ["mac-ssd", "price_macssd", "drive"],
    ["windows", "price_win", "machine"], ["windows-ssd", "price_winssd", "drive"],
  ]) {
    test(`session params for ${edition}`, async () => {
      setDigitalEnv();
      const { FakeStripe, calls } = fakeStripeCtor();
      const res = mockRes();
      await digitalSession.makeHandler(FakeStripe)(
        { method: "POST", body: JSON.stringify({ edition }), headers: {} }, res);
      assert.strictEqual(res.statusCode, 200);
      assert.deepStrictEqual(res.body, { clientSecret: "cs_test_x_secret_y", allowedCountries: ["US"] });
      assert.strictEqual(calls.ctor[0].key, "sk_test_fake");
      assert.strictEqual(calls.ctor[0].opts.apiVersion, "2026-03-25.dahlia");
      const p = calls.create[0];
      const meta = {
        edition, bind_to: bindTo, product_line: "digital",
        release: config.CURRENT_RELEASE,
        release_line: lineOf(config.CURRENT_RELEASE),
      };
      assert.strictEqual(p.mode, "payment");
      assert.strictEqual(p.ui_mode, "form");
      assert.deepStrictEqual(p.line_items, [{ price: priceId, quantity: 1 }]);
      assert.deepStrictEqual(p.automatic_tax, { enabled: true });
      assert.strictEqual(p.billing_address_collection, "required");
      assert.strictEqual(p.customer_creation, "always");
      assert.strictEqual(p.allow_promotion_codes, false);
      assert.deepStrictEqual(p.payment_method_types, ["card", "link"]);
      assert.deepStrictEqual(p.metadata, meta);
      assert.deepStrictEqual(p.payment_intent_data, { metadata: meta });
      assert.strictEqual(p.return_url,
        "https://www.dobi.guide/order-success.html?session_id={CHECKOUT_SESSION_ID}&type=digital");
      assert.strictEqual(p.shipping_address_collection, undefined);
      assert.strictEqual(p.shipping_options, undefined);
      assert.strictEqual(p.discounts, undefined);
      // Receipts are an account setting; nothing here may suppress them.
      assert.strictEqual(p.payment_intent_data.receipt_email, undefined);
      assert.strictEqual(JSON.stringify(p).includes("receipt"), false);
    });
  }

  test("a missing code is unchanged and does not look up a promotion code", async () => {
    setDigitalEnv();
    const { FakeStripe, calls } = fakeStripeCtor();
    const res = mockRes();
    const logged = await withLog(() => digitalSession.makeHandler(FakeStripe)(
      { method: "POST", body: { edition: "mac" }, headers: {} }, res));
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(calls.promos.length, 0);
    assert.strictEqual(calls.coupons.length, 0);
    assert.strictEqual(calls.create[0].discounts, undefined);
    assert.strictEqual(calls.create[0].allow_promotion_codes, false);
    assert.strictEqual(calls.create[0].billing_address_collection, "required");
    assert.deepStrictEqual(calls.create[0].automatic_tax, { enabled: true });
    assert.ok(!logged.some((l) => l.includes("promotion code")));
  });

  async function sessionWithCode(body, stripeOpts) {
    setDigitalEnv();
    const { FakeStripe, calls } = fakeStripeCtor(stripeOpts);
    const res = mockRes();
    const logged = await withLog(() => digitalSession.makeHandler(FakeStripe)(
      { method: "POST", body, headers: {} }, res));
    return { res, calls, logged };
  }

  function assertFullPrice(p) {
    assert.strictEqual(p.discounts, undefined);
    assert.strictEqual(p.allow_promotion_codes, false);
    assert.strictEqual(p.billing_address_collection, "required");
    assert.deepStrictEqual(p.automatic_tax, { enabled: true });
    assert.ok(p.payment_intent_data && p.payment_intent_data.metadata);
  }

  function assertDiscounted(p, promoId, { free = true } = {}) {
    assert.deepStrictEqual(p.discounts, [{ promotion_code: promoId }]);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(p, "allow_promotion_codes"), false);
    assert.strictEqual(p.billing_address_collection, "required");
    assert.deepStrictEqual(p.automatic_tax, { enabled: true });
    assert.strictEqual(p.customer_creation, "always");
    if (free) {
      // No PaymentIntent on a $0 total, so no payment_intent_data. The
      // edition stays on the session, which is what fulfillment reads.
      assert.strictEqual(p.payment_intent_data, undefined);
      assert.ok(p.metadata && p.metadata.edition);
    } else {
      assert.ok(p.payment_intent_data && p.payment_intent_data.metadata);
    }
  }

  test("a valid code adds discounts and omits allow_promotion_codes", async () => {
    const { res, calls, logged } = await sessionWithCode(
      { edition: "mac", code: "  friends  " },
      { promoList: { data: [promoWithCoupon(VALID_COUPON)] } });
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, { clientSecret: "cs_test_x_secret_y", allowedCountries: ["US"] });
    assert.doesNotMatch(JSON.stringify(res.body), /FRIENDS|promo_|discount/i);
    assert.deepStrictEqual(calls.promos, [{ code: "FRIENDS", active: true, limit: 1 }]);
    assert.strictEqual(calls.coupons.length, 0);
    assertDiscounted(calls.create[0], "promo_ok");
    assert.ok(!logged.some((l) => l.includes("promotion code") || l.includes("FRIENDS")));
  });

  test("promotion.coupon shape (object or id) is read the same way", async () => {
    const asObject = {
      id: "promo_new",
      active: true,
      times_redeemed: 0,
      max_redemptions: null,
      promotion: { type: "coupon", coupon: { id: "k_obj", valid: true, percent_off: 100 } },
    };
    let out = await sessionWithCode(
      { edition: "windows-ssd", code: "FRIENDS" },
      { promoList: { data: [asObject] } });
    assert.strictEqual(out.res.statusCode, 200);
    assert.deepStrictEqual(out.calls.promos, [{ code: "FRIENDS", active: true, limit: 1 }]);
    assert.strictEqual(out.calls.coupons.length, 0);
    assertDiscounted(out.calls.create[0], "promo_new");
    assert.strictEqual(out.calls.create[0].metadata.edition, "windows-ssd");

    out = await sessionWithCode(
      { edition: "mac", code: "friends" },
      {
        promoList: { data: [{
          id: "promo_id",
          active: true,
          times_redeemed: 0,
          max_redemptions: 10,
          promotion: { type: "coupon", coupon: "coupon_str" },
        }] },
        coupons: { coupon_str: { id: "coupon_str", valid: true, percent_off: 100, times_redeemed: 0 } },
      });
    assert.deepStrictEqual(out.calls.coupons, ["coupon_str"]);
    assertDiscounted(out.calls.create[0], "promo_id");
    assert.strictEqual(Object.prototype.hasOwnProperty.call(out.calls.create[0], "allow_promotion_codes"), false);

    out = await sessionWithCode(
      { edition: "mac", code: "HALF" },
      { promoList: { data: [promoWithCoupon({ id: "coupon_half", valid: true, percent_off: 50 })] } });
    assertDiscounted(out.calls.create[0], "promo_ok", { free: false });
    assert.strictEqual(out.calls.create[0].payment_intent_data.metadata.edition, "mac");
  });

  test("unknown, inactive, exhausted, or invalid coupons stay at the normal price", async () => {
    const cases = [
      { name: "unknown", promoList: { data: [] } },
      { name: "inactive", promoList: { data: [promoWithCoupon(VALID_COUPON, { active: false })] } },
      { name: "exhausted code", promoList: { data: [promoWithCoupon(VALID_COUPON, { max_redemptions: 1, times_redeemed: 1 })] } },
      { name: "exhausted coupon", promoList: { data: [promoWithCoupon({ valid: true, max_redemptions: 2, times_redeemed: 2 })] } },
      { name: "invalid coupon", promoList: { data: [promoWithCoupon({ valid: false, percent_off: 100 })] } },
      { name: "expired code", promoList: { data: [promoWithCoupon(VALID_COUPON, { expires_at: 1 })] } },
    ];
    for (const c of cases) {
      const { res, calls, logged } = await sessionWithCode(
        { edition: "mac", code: "FRIENDS" },
        { promoList: c.promoList });
      assert.strictEqual(res.statusCode, 200, c.name);
      assert.deepStrictEqual(res.body.allowedCountries, ["US"], c.name);
      assert.doesNotMatch(JSON.stringify(res.body), /FRIENDS|not found|invalid|exhausted/i, c.name);
      assert.deepStrictEqual(calls.promos, [{ code: "FRIENDS", active: true, limit: 1 }], c.name);
      assertFullPrice(calls.create[0]);
      assert.strictEqual(logged.length, 1, c.name);
      assert.strictEqual(logged[0], "create-digital-session: promotion code not applied");
      assert.doesNotMatch(logged[0], /FRIENDS|promo_ok/);
    }
  });

  test("a junk code skips the lookup and still checks out at the normal price", async () => {
    for (const code of ["FRIENDS!", "has space", "A".repeat(41), ""]) {
      const { res, calls, logged } = await sessionWithCode({ edition: "windows", code }, {});
      assert.strictEqual(res.statusCode, 200, code);
      assert.strictEqual(calls.promos.length, 0, code);
      assertFullPrice(calls.create[0]);
      if (code.trim() === "") {
        assert.ok(!logged.some((l) => l.includes("promotion code")), code);
      } else {
        assert.deepStrictEqual(logged, ["create-digital-session: promotion code not applied"], code);
        assert.ok(logged.every((l) => !l.includes(code)));
      }
    }
  });

  test("a promotion lookup error still creates a normal-price session", async () => {
    const { res, calls, logged } = await sessionWithCode(
      { edition: "mac-ssd", code: "FRIENDS" },
      { promoError: Object.assign(new Error("No such promotion code: FRIENDS"), { type: "StripeAPIError", code: "promo_gone" }) });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.clientSecret, "cs_test_x_secret_y");
    assert.doesNotMatch(JSON.stringify(res.body), /FRIENDS|promo_gone|Stripe/);
    assert.deepStrictEqual(calls.promos, [{ code: "FRIENDS", active: true, limit: 1 }]);
    assert.strictEqual(calls.create.length, 1);
    assertFullPrice(calls.create[0]);
    assert.strictEqual(calls.create[0].metadata.edition, "mac-ssd");
    assert.deepStrictEqual(logged, ["create-digital-session: promotion code not applied"]);
  });

  test("rejects unknown editions, GET, missing price, non-Stripe keys", async () => {
    setDigitalEnv();
    const { FakeStripe, calls } = fakeStripeCtor();
    const h = digitalSession.makeHandler(FakeStripe);
    let res = mockRes();
    await h({ method: "POST", body: { edition: "linux" }, headers: {} }, res);
    assert.strictEqual(res.statusCode, 400);
    res = mockRes();
    await h({ method: "POST", body: "{not json", headers: {} }, res);
    assert.strictEqual(res.statusCode, 400);
    res = mockRes();
    await h({ method: "GET", headers: {} }, res);
    assert.strictEqual(res.statusCode, 405);
    delete process.env.STRIPE_PRICE_DIGITAL_WINDOWS;
    res = mockRes();
    const logged = [];
    const origError = console.error;
    console.error = (...a) => { logged.push(a.join(" ")); };
    try {
      await h({ method: "POST", body: { edition: "windows" }, headers: {} }, res);
      assert.strictEqual(res.statusCode, 500);
      // buyers see a generic message; the env name only reaches the server log
      assert.strictEqual(res.body.error, "Checkout couldn't start. Please try again in a moment.");
      assert.doesNotMatch(JSON.stringify(res.body), /STRIPE|price/i);
      assert.ok(logged.some((l) => l.includes("STRIPE_PRICE_DIGITAL_WINDOWS")));
      process.env.STRIPE_SECRET_KEY = "nope";
      res = mockRes();
      await h({ method: "POST", body: { edition: "mac" }, headers: {} }, res);
      assert.strictEqual(res.statusCode, 500);
      assert.doesNotMatch(JSON.stringify(res.body), /STRIPE|nope/);
    } finally { console.error = origError; }
    assert.strictEqual(calls.create.length, 0);
  });

  test("Stripe errors become a generic 500", async () => {
    setDigitalEnv();
    class Boom {
      constructor() {
        this.checkout = { sessions: { create: async () => { throw Object.assign(new Error("bad"), { type: "StripeInvalidRequestError" }); } } };
      }
    }
    const res = mockRes();
    const reports = [];
    const origError = console.error;
    console.error = () => {};
    try {
      await digitalSession.makeHandler(Boom, { report: async (r) => { reports.push(r); } })({ method: "POST", body: { edition: "mac" }, headers: {} }, res);
    } finally { console.error = origError; }
    assert.strictEqual(res.statusCode, 500);
    assert.doesNotMatch(res.body.error, /bad/);
    assert.strictEqual(reports.length, 1);
    assert.strictEqual(reports[0].endpoint, "create-digital-session");
  });

  test("no test in this file reached the network", () => {
    assert.deepStrictEqual(fetchCalls, []);
  });

  test("digital code never references the SSD session endpoint", () => {
    for (const f of ["api/create-digital-session.js", "api/download.js", "api/_digital/entitlement.js",
      "api/_digital/link-token.js", "api/_digital/r2-presign.js", "api/_digital/digital-config.js"]) {
      const src = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
      assert.ok(!src.includes("require(\"./create-embedded-session") && !src.includes("require('./create-embedded-session"), f);
    }
  });
});

// ---------------------------------------------------------------- link token
describe("link tokens", () => {
  test("matches the Python vector from server/stripe_fulfill.py", () => {
    assert.strictEqual(
      linkToken("vector-secret", "cs_test_vector", "mac-ssd", 1798761600),
      "-SM7oqb2JMYTv7-iIqcSGVDuRYc4-Oowyiwug_CFGEM"
    );
  });
  const good = { s: "cs_test_vector", e: "mac-ssd", x: "1798761600", t: "-SM7oqb2JMYTv7-iIqcSGVDuRYc4-Oowyiwug_CFGEM" };
  test("valid before expiry, expired after", () => {
    assert.deepStrictEqual(verifyLink(good, "vector-secret", 1798761600),
      { ok: true, sessionId: "cs_test_vector", edition: "mac-ssd", expiresAt: 1798761600 });
    assert.strictEqual(verifyLink(good, "vector-secret", 1798761601).reason, "expired");
  });
  test("tampering fails", () => {
    for (const change of [{ e: "mac" }, { x: "1898761600" }, { s: "cs_test_other" }, { t: good.t.slice(0, -1) + "A" }]) {
      assert.strictEqual(verifyLink({ ...good, ...change }, "vector-secret", 0).reason, "bad_token");
    }
    assert.strictEqual(verifyLink(good, "other-secret", 0).reason, "bad_token");
  });
  test("malformed input", () => {
    assert.strictEqual(verifyLink({}, "vector-secret", 0).reason, "malformed");
    assert.strictEqual(verifyLink({ ...good, s: "pi_123" }, "vector-secret", 0).reason, "malformed");
    assert.strictEqual(verifyLink({ ...good, x: "soon" }, "vector-secret", 0).reason, "malformed");
    assert.strictEqual(verifyLink({ ...good, s: ["a"] }, "vector-secret", 0).reason, "malformed");
    assert.strictEqual(verifyLink(good, "", 0).reason, "malformed");
  });
});

// ---------------------------------------------------------------- presign
describe("R2 presign (SigV4, no SDK)", () => {
  test("matches AWS's published query-string example", () => {
    // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const url = presignUrl({
      host: "examplebucket.s3.amazonaws.com", path: "/test.txt",
      accessKeyId: "AKIAIOSFODNN7EXAMPLE",
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      region: "us-east-1", expiresIn: 86400, now: new Date("2013-05-24T00:00:00Z"),
    });
    assert.strictEqual(url,
      "https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
      "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
      "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host" +
      "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404");
  });
  test("R2 URL shape with attachment disposition", () => {
    const url = new URL(presignR2Get({
      accountId: "acct123", accessKeyId: "AKID", secretAccessKey: "SECRET",
      bucket: "dobi-releases", key: "v1.4.2/DoBi-darwin-v1.4.2.zip", expiresIn: 21600,
      now: new Date("2026-12-01T12:00:00Z"), downloadName: "DoBi-darwin-v1.4.2.zip",
    }));
    assert.strictEqual(url.host, "acct123.r2.cloudflarestorage.com");
    assert.strictEqual(url.pathname, "/dobi-releases/v1.4.2/DoBi-darwin-v1.4.2.zip");
    assert.strictEqual(url.searchParams.get("X-Amz-Credential"), "AKID/20261201/auto/s3/aws4_request");
    assert.strictEqual(url.searchParams.get("X-Amz-Expires"), "21600");
    assert.strictEqual(url.searchParams.get("response-content-disposition"),
      'attachment; filename="DoBi-darwin-v1.4.2.zip"');
    assert.match(url.searchParams.get("X-Amz-Signature"), /^[0-9a-f]{64}$/);
  });
  test("refuses lifetimes over R2's 7-day max", () => {
    assert.throws(() => presignUrl({ host: "h", path: "/p", accessKeyId: "a", secretAccessKey: "s", region: "auto", expiresIn: 604801 }));
    assert.throws(() => presignUrl({ host: "h", path: "/p", accessKeyId: "a", secretAccessKey: "s", region: "auto", expiresIn: 0 }));
  });
});

// ---------------------------------------------------------------- entitlement
function paidSession(over = {}) {
  return {
    id: "cs_test_1", status: "complete", payment_status: "paid", created: 1_763_600_000,
    metadata: {
      product_line: "digital", edition: "windows", release: config.CURRENT_RELEASE,
    },
    payment_intent: { id: "pi_1", latest_charge: { id: "ch_1", refunded: false, disputed: false } },
    ...over,
  };
}
const SUBJECT = { type: "checkout_session", id: "cs_test_1" };
const ASSET = { kind: "base", edition: "windows" };

describe("entitlement (Phase 1: Stripe session check)", () => {
  test("paid digital session for the edition is allowed; expands the charge", async () => {
    const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: paidSession() });
    const v = await new StripeSessionEntitlements(new FakeStripe("sk_test_fake")).check({ subject: SUBJECT, asset: ASSET });
    assert.deepStrictEqual(v, {
      allowed: true, reason: "paid", edition: "windows",
      baseLine: lineOf(config.CURRENT_RELEASE),
      updates: { state: "none" },
      subscriptionId: undefined,
      session: {
        metadata: { product_line: "digital", edition: "windows", release: config.CURRENT_RELEASE },
        created: 1_763_600_000,
        mode: undefined,
      },
    });
    assert.deepStrictEqual(calls.retrieve[0], { id: "cs_test_1", opts: { expand: ["payment_intent.latest_charge"] } });
  });
  const cases = [
    ["refunded", paidSession({ payment_intent: { latest_charge: { refunded: true, disputed: false } } })],
    ["unpaid", paidSession({ payment_status: "unpaid" })],
    ["incomplete", paidSession({ status: "open" })],
    ["incomplete", paidSession({ status: "expired", payment_status: "no_payment_required", payment_intent: null })],
    ["wrong_edition", paidSession({ metadata: { product_line: "digital", edition: "mac" } })],
    ["not_digital", paidSession({ metadata: { edition: "windows" } })],
  ];
  for (const [reason, session] of cases) {
    test(`denied: ${reason}`, async () => {
      const { FakeStripe } = fakeStripeCtor({ retrieveResult: session });
      const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET });
      assert.deepStrictEqual(v, { allowed: false, reason });
    });
  }
  test("100%-off promo ($0, no PaymentIntent) is allowed", async () => {
    const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: paidSession({
      payment_status: "no_payment_required", amount_total: 0, payment_intent: null }) });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET });
    assert.deepStrictEqual(v, {
      allowed: true, reason: "no_payment_required", edition: "windows",
      baseLine: lineOf(config.CURRENT_RELEASE),
      updates: { state: "none" },
      subscriptionId: undefined,
      session: {
        metadata: { product_line: "digital", edition: "windows", release: config.CURRENT_RELEASE },
        created: 1_763_600_000,
        mode: undefined,
      },
    });
    assert.strictEqual(calls.disputes.length, 0);
  });
  test("$0 order still needs the digital product line and the right edition", async () => {
    for (const [reason, metadata] of [["not_digital", { edition: "windows" }], ["wrong_edition", { product_line: "digital", edition: "mac" }]]) {
      const { FakeStripe } = fakeStripeCtor({ retrieveResult: paidSession({
        payment_status: "no_payment_required", payment_intent: null, metadata }) });
      const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET });
      assert.deepStrictEqual(v, { allowed: false, reason });
    }
  });

  const disputedSession = () => paidSession({ payment_intent: { id: "pi_1", latest_charge: { refunded: false, disputed: true } } });
  for (const [label, disputes, allowed] of [
    ["open dispute blocks", { data: [{ status: "needs_response" }], has_more: false }, false],
    ["under review blocks", { data: [{ status: "under_review" }], has_more: false }, false],
    ["lost blocks", { data: [{ status: "lost" }], has_more: false }, false],
    ["won restores", { data: [{ status: "won" }], has_more: false }, true],
    ["closed inquiry restores", { data: [{ status: "warning_closed" }], has_more: false }, true],
    ["won + open second dispute blocks", { data: [{ status: "won" }, { status: "needs_response" }], has_more: false }, false],
    ["no disputes found blocks (fail closed)", { data: [], has_more: false }, false],
    ["unpaged list blocks (fail closed)", { data: [{ status: "won" }], has_more: true }, false],
  ]) {
    test(`disputed charge: ${label}`, async () => {
      const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: disputedSession(), disputes });
      const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET });
      assert.strictEqual(v.allowed, allowed);
      if (!allowed) assert.strictEqual(v.reason, "disputed");
      assert.deepStrictEqual(calls.disputes, [{ payment_intent: "pi_1", limit: 10 }]);
    });
  }
  test("dispute lookup errors propagate (download returns 503)", async () => {
    const { FakeStripe } = fakeStripeCtor({ retrieveResult: disputedSession(), disputesError: new Error("network") });
    await assert.rejects(new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET }));
  });
  test("undisputed charges never list disputes", async () => {
    const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: paidSession() });
    await new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET });
    assert.strictEqual(calls.disputes.length, 0);
  });

  test("partial refund keeps access (matches PA: only full refunds revoke)", async () => {
    const { FakeStripe } = fakeStripeCtor({ retrieveResult: paidSession({ payment_intent: { latest_charge: { refunded: false, amount_refunded: 500, disputed: false } } }) });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET });
    assert.strictEqual(v.allowed, true);
  });
  test("missing session is a denial, other Stripe errors throw", async () => {
    let { FakeStripe } = fakeStripeCtor({ retrieveError: Object.assign(new Error("No such"), { statusCode: 404 }) });
    let v = await new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET });
    assert.deepStrictEqual(v, { allowed: false, reason: "not_found" });
    ({ FakeStripe } = fakeStripeCtor({ retrieveError: new Error("network") }));
    await assert.rejects(new StripeSessionEntitlements(new FakeStripe("k")).check({ subject: SUBJECT, asset: ASSET }));
  });
  test("unsupported subjects and assets (Phase 2 shapes) are denied without a Stripe call", async () => {
    const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: paidSession() });
    const ent = new StripeSessionEntitlements(new FakeStripe("k"));
    assert.strictEqual((await ent.check({ subject: { type: "customer", id: "cus_1" }, asset: ASSET })).reason, "unsupported_subject");
    assert.strictEqual((await ent.check({ subject: SUBJECT, asset: { kind: "pack", id: "x" } })).reason, "unsupported_asset");
    assert.strictEqual(calls.retrieve.length, 0);
  });
});

// ---------------------------------------------------------------- /download
describe("GET /download", () => {
  const SECRET = "test-link-secret";
  const NOW = new Date("2026-12-01T12:00:00Z");
  const NOW_S = Math.floor(NOW.getTime() / 1000);

  function setDownloadEnv() {
    process.env.DOWNLOAD_LINK_SECRET = SECRET;
    process.env.STRIPE_SECRET_KEY = "sk_test_fake";
    process.env.R2_ACCOUNT_ID = "acct123";
    process.env.R2_ACCESS_KEY_ID = "AKID";
    process.env.R2_SECRET_ACCESS_KEY = "R2SECRET";
    process.env.R2_BUCKET = "dobi-releases";
  }
  function link(edition = "windows", x = NOW_S + 3600, s = "cs_test_1") {
    return { s, e: edition, x: String(x), t: linkToken(SECRET, s, edition, x) };
  }
  function handlerWith(session, presignCalls = []) {
    const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: session });
    const h = download.makeHandler({
      Stripe: FakeStripe, now: () => NOW,
      presign: (args) => { presignCalls.push(args); return "https://r2.example/signed"; },
    });
    return { h, calls, presignCalls };
  }
  function quiet(fn) {
    const w = console.warn, e = console.error;
    console.warn = () => {}; console.error = () => {};
    return fn().finally(() => { console.warn = w; console.error = e; });
  }

  test("valid link for a paid purchase redirects to a presigned R2 URL", async () => {
    setDownloadEnv();
    const { h, calls, presignCalls } = handlerWith(paidSession());
    const res = mockRes();
    await h({ method: "GET", query: link() }, res);
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(res.headers.location, "https://r2.example/signed");
    assert.strictEqual(res.headers["cache-control"], "no-store");
    assert.strictEqual(calls.retrieve[0].id, "cs_test_1");
    const p = presignCalls[0];
    assert.strictEqual(p.bucket, "dobi-releases");
    const manifest = require("../api/_digital/releases.json");
    const win = manifest.releases.find((r) => r.version === manifest.current).editions.windows;
    assert.strictEqual(p.key, win.r2_key);
    assert.strictEqual(p.expiresIn, config.PRESIGN_TTL_SECONDS);
    assert.strictEqual(p.downloadName, win.r2_key.split("/").pop());
    assert.strictEqual(p.now, NOW);
  });

  test("works through the real presigner and req.url parsing", async () => {
    setDownloadEnv();
    const { FakeStripe } = fakeStripeCtor({ retrieveResult: paidSession() });
    const h = download.makeHandler({ Stripe: FakeStripe, now: () => NOW });
    const res = mockRes();
    await h({ method: "GET", url: "/download?" + new URLSearchParams(link()).toString() }, res);
    assert.strictEqual(res.statusCode, 302);
    assert.match(res.headers.location, /^https:\/\/acct123\.r2\.cloudflarestorage\.com\/dobi-releases\/v.+X-Amz-Signature=[0-9a-f]{64}$/);
  });

  test("expired link -> 410 without a Stripe call", async () => {
    setDownloadEnv();
    const { h, calls } = handlerWith(paidSession());
    const res = mockRes();
    await h({ method: "GET", query: link("windows", NOW_S - 1) }, res);
    assert.strictEqual(res.statusCode, 410);
    assert.match(res.body, /expired/);
    assert.match(res.body, new RegExp(`last ${config.LINK_TTL_DAYS} days`));
    assert.strictEqual(calls.retrieve.length, 0);
  });

  test("tampered link -> 403, malformed -> 400, no Stripe call", async () => {
    setDownloadEnv();
    const { h, calls } = handlerWith(paidSession());
    let res = mockRes();
    await h({ method: "GET", query: { ...link(), e: "mac" } }, res);
    assert.strictEqual(res.statusCode, 403);
    res = mockRes();
    await h({ method: "GET", query: {} }, res);
    assert.strictEqual(res.statusCode, 400);
    res = mockRes();
    await h({ method: "GET", query: link("linux") }, res);
    assert.strictEqual(res.statusCode, 400);
    assert.strictEqual(calls.retrieve.length, 0);
  });

  test("refunded purchase -> 403, no presign", async () => {
    setDownloadEnv();
    const { h, presignCalls } = handlerWith(paidSession({ payment_intent: { latest_charge: { refunded: true } } }));
    const res = mockRes();
    await quiet(() => h({ method: "GET", query: link() }, res));
    assert.strictEqual(res.statusCode, 403);
    assert.strictEqual(presignCalls.length, 0);
  });

  test("missing config or Stripe failure -> 503", async () => {
    setDownloadEnv();
    delete process.env.R2_BUCKET;
    let { h } = handlerWith(paidSession());
    let res = mockRes();
    await h({ method: "GET", query: link() }, res);
    assert.strictEqual(res.statusCode, 503);
    setDownloadEnv();
    const { FakeStripe } = fakeStripeCtor({ retrieveError: new Error("network") });
    h = download.makeHandler({ Stripe: FakeStripe, now: () => NOW, presign: () => "x" });
    res = mockRes();
    await quiet(() => h({ method: "GET", query: link() }, res));
    assert.strictEqual(res.statusCode, 503);
    delete process.env.DOWNLOAD_LINK_SECRET;
    res = mockRes();
    await h({ method: "GET", query: link() }, res);
    assert.strictEqual(res.statusCode, 503);
  });

  test("POST -> 405", async () => {
    setDownloadEnv();
    const { h } = handlerWith(paidSession());
    const res = mockRes();
    await h({ method: "POST", query: link() }, res);
    assert.strictEqual(res.statusCode, 405);
  });

  test("vercel.json rewrites /download to the function", () => {
    const v = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "vercel.json"), "utf8"));
    assert.deepStrictEqual(v.rewrites, [{ source: "/download", destination: "/api/download" }]);
  });
});

// ---------------------------------------------------------------- checkout.html
describe("checkout.html edition mode", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "checkout.html"), "utf8");
  test("digital editions post to the digital endpoint and skip shipping", () => {
    assert.match(html, /DIGITAL_EDITIONS = \["mac", "mac-ssd", "windows", "windows-ssd"\]/);
    assert.match(html, /edition \? "\/api\/create-digital-session" : "\/api\/create-embedded-session"/);
    assert.match(html, /no shipping quote/);
    assert.match(html, /if \(!platform && !edition && !updatesAddFrom\)/);
  });
  test("a friend code from the URL is sent only for a digital edition", () => {
    assert.match(html, /function parseFriendCode\(\)/);
    assert.match(html, /var friendCode = parseFriendCode\(\);/);
    assert.match(html, /edition \? \{ edition: edition \} : \{ platform: platform \}/);
    assert.match(html, /if \(edition && friendCode\) payload\.code = friendCode;/);
    const fetchStart = html.indexOf("function fetchClientSecret");
    const fetchBlock = html.slice(fetchStart, html.indexOf("function updateShippingOptions", fetchStart));
    assert.doesNotMatch(fetchBlock, /platform: platform,\s*code/);
  });
  test("US-only is an inline note: no full-page error, no error report", () => {
    const start = html.indexOf('checkoutForm.on("confirm"');
    const block = html.slice(start, html.indexOf("var shippingAddress", start));
    assert.match(block, /Digital editions are only available with a US billing address/);
    assert.match(block, /DoBi Updates checkout is only available with a US billing address/);
    assert.doesNotMatch(block, /showError|reportClientError/);
    assert.match(html, /id="checkout-inline-message"[^>]*role="alert"[^>]*hidden/);
    assert.doesNotMatch(html, /digital-country/);
  });
});

describe("link lifetime has one source", () => {
  test("no hardcoded 30-day text in the digital code or pages", () => {
    for (const f of ["api/create-digital-session.js", "api/download.js", "api/_digital/entitlement.js",
      "api/_digital/link-token.js", "api/_digital/r2-presign.js", "checkout.html", "order-success.html"]) {
      let src = fs.readFileSync(path.join(__dirname, "..", f), "utf8");
      if (f === "checkout.html") {
        src = src.replace(/<span id="checkout-updates-copy">[\s\S]*?<\/span>/, "");
      }
      assert.doesNotMatch(src, /30[ -]days?|30-day/, f);
    }
    const cfg = fs.readFileSync(path.join(__dirname, "..", "api/_digital/digital-config.js"), "utf8");
    assert.strictEqual((cfg.match(/LINK_TTL_DAYS = /g) || []).length, 1);
  });
});

describe("Vercel Hobby function limit", () => {
  // Every .js under api/ is a Serverless Function unless a path segment starts
  // with "_". Hobby allows at most 12 per deployment.
  test("api/ deploys at most 12 functions", () => {
    const root = path.join(__dirname, "..", "api");
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      if (d.name.startsWith("_") || d.name.startsWith(".")) return [];
      const p = path.join(dir, d.name);
      return d.isDirectory() ? walk(p) : (/\.(js|mjs|cjs|ts)$/.test(d.name) ? [p] : []);
    });
    const fns = walk(root);
    assert.ok(fns.length <= 12, `${fns.length} functions: ${fns.map((f) => path.relative(root, f)).join(", ")}`);
  });
});

// ------------------------------------------------- billing country on confirm
describe("checkout billing country lookup (static/checkout-country.js)", () => {
  const { countryFrom, resolveBillingCountry, countryAllowed } = require("../static/checkout-country");
  const ca = { billingAddress: { name: "A", address: { country: "ca", line1: "1 Main" } } };
  const us = { billingAddress: { address: { country: "US" } } };
  const actionsWith = (billingAddress) => () => Promise.resolve({ type: "success", actions: { getSession: () => ({ billingAddress }) } });

  test("countryFrom reads value.billingAddress.address.country and tolerates junk", () => {
    assert.strictEqual(countryFrom(ca), "CA");
    assert.strictEqual(countryFrom({ address: { country: "us " } }), "US");
    assert.strictEqual(countryFrom({ billingAddress: null }), null);
    assert.strictEqual(countryFrom({ billingAddress: { address: { country: "" } } }), null);
    assert.strictEqual(countryFrom({ billingAddress: { address: { country: 7 } } }), null);
    assert.strictEqual(countryFrom(undefined), null);
  });

  test("form.getValue() wins (sync or async)", async () => {
    assert.strictEqual(await resolveBillingCountry({ form: { getValue: () => Promise.resolve(ca) }, lastValue: us }), "CA");
    assert.strictEqual(await resolveBillingCountry({ form: { getValue: () => ca }, lastValue: us }), "CA");
  });

  test("falls back to the last change value, then getSession().billingAddress", async () => {
    const noBilling = { form: { getValue: async () => ({ email: "x@y.z" }) } };
    assert.strictEqual(await resolveBillingCountry({ ...noBilling, lastValue: ca, loadActions: actionsWith({ address: { country: "US" } }) }), "CA");
    assert.strictEqual(await resolveBillingCountry({ ...noBilling, lastValue: { email: "x" }, loadActions: actionsWith({ address: { country: "DE" } }) }), "DE");
  });

  test("errors anywhere resolve to null (fail open), never reject", async () => {
    const boom = () => { throw new Error("x"); };
    assert.strictEqual(await resolveBillingCountry({ form: { getValue: boom }, loadActions: boom }), null);
    assert.strictEqual(await resolveBillingCountry({ form: { getValue: () => Promise.reject(new Error("x")) },
      loadActions: () => Promise.reject(new Error("y")) }), null);
    assert.strictEqual(await resolveBillingCountry({ loadActions: () => Promise.resolve({ type: "error", error: {} }) }), null);
    assert.strictEqual(await resolveBillingCountry({ loadActions: () => Promise.resolve({ type: "success", actions: { getSession: boom } }) }), null);
    assert.strictEqual(await resolveBillingCountry(), null);
  });

  test("countryAllowed blocks only a known, disallowed country", () => {
    assert.strictEqual(countryAllowed("CA", ["US"]), false);
    assert.strictEqual(countryAllowed("US", ["US"]), true);
    assert.strictEqual(countryAllowed(null, ["US"]), true);
    assert.strictEqual(countryAllowed("CA", null), true);
    assert.strictEqual(countryAllowed("CA", []), true);
  });

  test("checkout.html loads the helper and resolves the country on confirm", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "checkout.html"), "utf8");
    assert.match(html, /<script src="static\/checkout-country\.js\?v=\d+"><\/script>/);
    const start = html.indexOf('checkoutForm.on("confirm"');
    const block = html.slice(start, html.indexOf("var shippingAddress", start));
    assert.match(block, /resolveBillingCountry\(\{\s*form: checkoutForm,\s*lastValue: lastFormValue,/);
    assert.match(block, /checkout\.loadActions\(\)/);
    assert.doesNotMatch(block, /countryAllowed\(event\.value\)/);
    assert.match(html, /if \(event && event\.value\) lastFormValue = event\.value;/);
  });
});

describe("US-only block hands the form back (no stuck Pay spinner)", () => {
  const { rejectConfirm } = require("../static/checkout-country");
  // Mirrors stripe.js (dahlia) checkout-form confirm wrapper: it awaits the
  // handler's return value and resets the Pay button + fields to editable when
  // that value is {type: "checkout-form-confirm-result", status: "rejected"|"cancelled"}.
  const stripeResetsForm = async (handlerResult) => {
    const r = await Promise.resolve(handlerResult);
    return !!(r && typeof r === "object" && r.type === "checkout-form-confirm-result" &&
      (r.status === "rejected" || r.status === "cancelled"));
  };

  test("rejectConfirm returns the reset result for a Pay-button event", async () => {
    const ev = { source: "checkout-form-pay-button", paymentMethodType: "card" };
    assert.deepStrictEqual(rejectConfirm(ev), { type: "checkout-form-confirm-result", status: "rejected" });
    assert.strictEqual(await stripeResetsForm(Promise.resolve(rejectConfirm(ev))), true);
    assert.strictEqual(await stripeResetsForm(undefined), false); // old code: spinner stuck
  });

  test("wallet (ECE) events also get paymentFailed(), and a throwing one is tolerated", () => {
    const calls = [];
    rejectConfirm({ source: "checkout-form-ece", paymentFailed: (o) => calls.push(o) });
    assert.deepStrictEqual(calls, [{ reason: "fail" }]);
    assert.doesNotThrow(() => rejectConfirm({ paymentFailed: () => { throw new Error("x"); } }));
    assert.doesNotThrow(() => rejectConfirm(undefined));
  });

  test("checkout.html returns the confirm promise and rejects on a blocked country", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "checkout.html"), "utf8");
    const start = html.indexOf('checkoutForm.on("confirm"');
    const block = html.slice(start, html.indexOf("var shippingAddress", start));
    assert.match(block, /return lookup\.catch\(/);
    assert.match(block, /updatesAddFrom[\s\S]*Digital editions/);
    assert.match(block, /return CountryLib\.rejectConfirm\(event\);/);
    assert.match(block, /return proceedWithConfirm\(\);/);
    assert.match(html, /function proceedWithConfirm\(\) \{\s*return checkout\.loadActions\(\)/);
    assert.match(html, /return actions\.confirm\(\{ formConfirmEvent: event \}\)/);
  });
});

describe("checkout.html bootstrap generation", () => {
  test("ignores stale bootstrap on mount and in catch", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "checkout.html"), "utf8");
    assert.match(html, /if \(loadGeneration !== bootstrapGeneration\) return null/);
    assert.match(html, /\.catch\(function \(err\) \{\s*if \(loadGeneration !== bootstrapGeneration\) return;/);
  });

  test("Updates add path sets allowedCountries from create-updates-session", () => {
    const html = fs.readFileSync(path.join(__dirname, "..", "checkout.html"), "utf8");
  assert.match(html, /if \(updatesAddFrom\)[\s\S]*allowedCountries = data\.allowedCountries/);
  });
});

describe("order-success.html copy", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "order-success.html"), "utf8");
  test("digital orders see key + Stripe receipt as separate emails, no SSD shipping text", () => {
    const digital = html.match(/<p class="confirm-detail" id="confirm-digital" hidden>([\s\S]*?)<\/p>/);
    assert.ok(digital);
    assert.match(digital[1], /two separate emails/);
    assert.match(digital[1], /license key and download link/);
    assert.match(digital[1], /receipt from Stripe/);
    assert.doesNotMatch(digital[1], /ship|business days|SSD/);
    const ssd = html.match(/<p class="confirm-detail" id="confirm-ssd">([\s\S]*?)<\/p>/);
    assert.ok(ssd && /5&ndash;7 business days/.test(ssd[1]));
    assert.match(html, /typeDigital[\s\S]*confirm-ssd"\)\.hidden = true/);
    assert.match(html, /confirm-digital"\)\.hidden = false/);
  });

  test("the type=digital toggle swaps the paragraphs", () => {
    const script = html.match(/<script>\s*(\(function \(\) \{[\s\S]*?fetch\("\/api\/stripe-publishable-key"\)[\s\S]*?\}\)\(\);)\s*<\/script>/);
    assert.ok(script, "toggle script");
    const run = (search) => {
      const els = {
        "confirm-ssd": { hidden: false },
        "confirm-digital": { hidden: true },
        "confirm-digital-updates": { hidden: true },
        "confirm-updates-only": { hidden: true },
        "updates-add-card": { hidden: true },
        "updates-add-btn": { href: "#" },
      };
      globalThis.fetch = async () => ({ json: async () => ({}) });
      new Function("window", "document", "fetch", script[1])(
        { location: { search } },
        { getElementById: (id) => els[id] },
        globalThis.fetch,
      );
      return els;
    };
    let els = run("?session_id=cs_test_1&type=digital");
    assert.deepStrictEqual([els["confirm-ssd"].hidden, els["confirm-digital"].hidden], [true, false]);
    els = run("?session_id=cs_test_1&type=digital&updates=1");
    assert.strictEqual(els["confirm-digital-updates"].hidden, false);
    els = run("?session_id=cs_test_1");
    assert.deepStrictEqual([els["confirm-ssd"].hidden, els["confirm-digital"].hidden], [false, true]);
    els = run("?type=digitalx");
    assert.deepStrictEqual([els["confirm-ssd"].hidden, els["confirm-digital"].hidden], [false, true]);
  });

  test("updates add card hidden when flag off", () => {
    const script = html.match(/<script>\s*(\(function \(\) \{[\s\S]*?fetch\("\/api\/stripe-publishable-key"\)[\s\S]*?\}\)\(\);)\s*<\/script>/)[1];
    globalThis.fetch = async () => ({ json: async () => ({ updatesEnabled: false }) });
    const els = { "confirm-ssd": { hidden: false }, "confirm-digital": { hidden: true }, "updates-add-card": { hidden: true }, "updates-add-btn": { textContent: "", href: "#" }, "updates-add-copy": { textContent: "" } };
    new Function("window", "document", "fetch", script)(
      { location: { search: "?session_id=cs_x&type=digital&add_t=tok" } },
      { getElementById: (id) => els[id] },
      globalThis.fetch,
    );
    assert.strictEqual(els["updates-add-card"].hidden, true);
  });

  test("updates add card hidden on ineligible preview", () => {
    const script = html.match(/<script>\s*(\(function \(\) \{[\s\S]*?fetch\("\/api\/stripe-publishable-key"\)[\s\S]*?\}\)\(\);)\s*<\/script>/)[1];
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("stripe-publishable-key")) {
        return { json: async () => ({ updatesEnabled: true }) };
      }
      return { ok: false, json: async () => ({ error: "Invalid request" }) };
    };
    const els = { "confirm-ssd": { hidden: true }, "confirm-digital": { hidden: false }, "updates-add-card": { hidden: true }, "updates-add-btn": { textContent: "Add", href: "#" }, "updates-add-copy": { textContent: "" } };
    new Function("window", "document", "fetch", script)(
      { location: { search: "?session_id=cs_x&type=digital&add_t=tok" } },
      { getElementById: (id) => els[id] },
      globalThis.fetch,
    );
    assert.strictEqual(els["updates-add-card"].hidden, true);
  });

  test("firstYear false shows $39 label on success card", async () => {
    const script = html.match(/<script>\s*(\(function \(\) \{[\s\S]*?fetch\("\/api\/stripe-publishable-key"\)[\s\S]*?\}\)\(\);)\s*<\/script>/)[1];
    globalThis.fetch = async (url) => {
      if (String(url).includes("stripe-publishable-key")) {
        return { json: async () => ({ updatesEnabled: true }) };
      }
      return { ok: true, json: async () => ({ firstYear: false }) };
    };
    const els = {
      "confirm-ssd": { hidden: true },
      "confirm-digital": { hidden: false },
      "updates-add-card": { hidden: true },
      "updates-add-btn": { textContent: "Add DoBi Updates for $29", href: "#" },
      "updates-add-copy": { textContent: "$29" },
    };
    new Function("window", "document", "fetch", script)(
      { location: { search: "?session_id=cs_x&type=digital&add_t=tok" } },
      { getElementById: (id) => els[id] },
      globalThis.fetch,
    );
    await new Promise((r) => { setTimeout(r, 30); });
    assert.strictEqual(els["updates-add-card"].hidden, false);
    assert.match(els["updates-add-btn"].textContent, /\$39/);
    assert.match(els["updates-add-copy"].textContent, /\$39/);
  });
});
