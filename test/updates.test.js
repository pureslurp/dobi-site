/**
 * B-21 slice 3: Updates checkout, entitlement, resolver, download upgrade log.
 */
const { test, describe, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

globalThis.fetch = async () => { throw new Error("network disabled"); };

const config = require("../api/_digital/digital-config");
const { resolveVersion, lineOf, compareLine } = require("../api/_digital/releases");
const digitalSession = require("../api/create-digital-session");
const updatesSession = require("../api/create-updates-session");
const embeddedSession = require("../api/create-embedded-session");
const { StripeSessionEntitlements } = require("../api/_digital/entitlement");
const download = require("../api/download");
const {
  linkToken, verifyUpdatesAddToken, formatUpdatesAddToken,
} = require("../api/_digital/link-token");
const {
  withinAddWindow,
  validateBaseForUpdatesAdd,
  buildCombinedDigitalSessionParams,
  buildStandaloneUpdatesSessionParams,
} = require("../api/_digital/updates-checkout");

const ENV_KEYS = [
  "VERCEL_ENV", "DIGITAL_CHECKOUT_ENABLED", "UPDATES_ENABLED",
  "STRIPE_SECRET_KEY", "SITE_URL", "STRIPE_PRICE_DIGITAL_MAC",
  "STRIPE_PRICE_UPDATES_YEARLY", "STRIPE_COUPON_UPDATES_FIRST_YEAR",
  "DOWNLOAD_LINK_SECRET", "DOWNLOAD_DRY_RUN", "R2_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET",
  "STRIPE_PRICE_SSD_MAC",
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

function setBaseEnv() {
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  process.env.SITE_URL = "https://www.dobi.guide";
  process.env.STRIPE_PRICE_DIGITAL_MAC = "price_mac";
}

function setUpdatesEnv() {
  setBaseEnv();
  process.env.UPDATES_ENABLED = "1";
  process.env.STRIPE_PRICE_UPDATES_YEARLY = "price_updates";
  process.env.STRIPE_COUPON_UPDATES_FIRST_YEAR = "coupon_updates_10";
}

function fakeStripeCtor(hooks = {}) {
  const calls = { create: [], retrieve: [], list: { subscriptions: [], invoicePayments: [] }, invoices: {}, paymentIntents: {}, subscriptions: {} };
  class FakeStripe {
    constructor(key, opts) { this.key = key; this.opts = opts; }
    get checkout() {
      return {
        sessions: {
          create: async (params) => { calls.create.push(params); return hooks.createResult || { client_secret: "cs_sec" }; },
          retrieve: async (id, opts) => {
            calls.retrieve.push({ id, opts });
            if (hooks.retrieveError) throw hooks.retrieveError;
            return hooks.retrieveResult;
          },
        },
      };
    }
    get subscriptions() {
      return {
        list: async (params) => {
          calls.list.subscriptions.push(params);
          return hooks.subscriptionsList || { data: [] };
        },
        retrieve: async (id) => hooks.subscriptionsRetrieve?.[id] || hooks.subscriptionsRetrieve,
        update: async (id, params) => {
          calls.subscriptionsUpdate = calls.subscriptionsUpdate || [];
          calls.subscriptionsUpdate.push({ id, params });
          if (hooks.subscriptionUpdateError) throw hooks.subscriptionUpdateError;
          return { id, metadata: params.metadata };
        },
      };
    }
    get invoicePayments() {
      return {
        list: async (params) => {
          calls.list.invoicePayments.push(params);
          return hooks.invoicePaymentsList || { data: [] };
        },
      };
    }
    get paymentIntents() {
      return {
        retrieve: async (id, opts) => {
          if (hooks.paymentIntentsRetrieve) return hooks.paymentIntentsRetrieve(id, opts);
          return { id, latest_charge: hooks.charge || { refunded: false, disputed: false } };
        },
      };
    }
    get invoices() {
      return {
        retrieve: async (id) => hooks.invoicesRetrieve?.[id] || hooks.invoicesRetrieve,
      };
    }
    get disputes() {
      return {
        list: async () => hooks.disputes || { data: [], has_more: false },
      };
    }
  }
  return { FakeStripe, calls };
}

function fixtureLapsedManifest() {
  return {
    schema: 1,
    current: "1.7.0",
    grandfather_line: "1.5",
    releases: [
      {
        version: "1.5.1", line: "1.5", released_at: "2026-12-14T04:41:42Z",
        editions: {
          mac: { r2_key: "v1.5.1/mac.zip", sha256: "a".repeat(64) },
          "mac-ssd": { r2_key: "v1.5.1/mac-ssd.zip", sha256: "b".repeat(64) },
          windows: { r2_key: "v1.5.1/win.zip", sha256: "c".repeat(64) },
          "windows-ssd": { r2_key: "v1.5.1/win-ssd.zip", sha256: "d".repeat(64) },
        },
      },
      {
        version: "1.6.0", line: "1.6", released_at: "2027-01-01T00:00:00Z",
        editions: {
          mac: { r2_key: "v1.6.0/mac.zip", sha256: "e".repeat(64) },
          "mac-ssd": { r2_key: "v1.6.0/mac-ssd.zip", sha256: "f".repeat(64) },
          windows: { r2_key: "v1.6.0/win.zip", sha256: "g".repeat(64) },
          "windows-ssd": { r2_key: "v1.6.0/win-ssd.zip", sha256: "h".repeat(64) },
        },
      },
      {
        version: "1.7.0", line: "1.7", released_at: "2027-06-01T00:00:00Z",
        editions: {
          mac: { r2_key: "v1.7.0/mac.zip", sha256: "i".repeat(64) },
          "mac-ssd": { r2_key: "v1.7.0/mac-ssd.zip", sha256: "j".repeat(64) },
          windows: { r2_key: "v1.7.0/win.zip", sha256: "k".repeat(64) },
          "windows-ssd": { r2_key: "v1.7.0/win-ssd.zip", sha256: "l".repeat(64) },
        },
      },
    ],
  };
}

describe("resolveVersion with Updates states", () => {
  const manifest = fixtureLapsedManifest();
  test("lapsed between 1.6 and 1.7 releases gets 1.6 patch line", () => {
    const r = resolveVersion({
      manifest,
      edition: "mac",
      baseLine: "1.5",
      updates: { state: "lapsed", paidThrough: "2027-03-01T00:00:00Z" },
    });
    assert.strictEqual(r.ok && r.version, "1.6.0");
  });
  test("lapsed after 1.7 line start gets 1.7", () => {
    const r = resolveVersion({
      manifest,
      edition: "mac",
      baseLine: "1.5",
      updates: { state: "lapsed", paidThrough: "2027-08-01T00:00:00Z" },
    });
    assert.strictEqual(r.ok && r.version, "1.7.0");
  });
  test("non-subscriber stays on base line patch", () => {
    const r = resolveVersion({
      manifest, edition: "mac", baseLine: "1.5", updates: { state: "none" },
    });
    assert.strictEqual(r.ok && r.version, "1.5.1");
  });
  test("active subscriber gets highest line", () => {
    const r = resolveVersion({
      manifest, edition: "mac", baseLine: "1.5", updates: { state: "active" },
    });
    assert.strictEqual(r.ok && r.version, "1.7.0");
  });
});

describe("flag-off digital session snapshot", () => {
  test("unchecked params unchanged from slice 1a", () => {
    setBaseEnv();
    const p = digitalSession.buildSessionParams(
      "mac", "price_mac", "https://www.dobi.guide", null);
    assert.strictEqual(p.mode, "payment");
    assert.strictEqual(p.customer_creation, "always");
    assert.deepStrictEqual(p.payment_intent_data.metadata.release_line, "1.5");
    assert.strictEqual(p.discounts, undefined);
  });
  test("updates endpoint 404 when flag off", async () => {
    setBaseEnv();
    const { FakeStripe } = fakeStripeCtor();
    const res = mockRes();
    await updatesSession.makeHandler(FakeStripe)({ method: "POST", body: { from: "cs_x" } }, res);
    assert.strictEqual(res.statusCode, 404);
  });
  test("code plus updates returns 400 when flag on", async () => {
    setUpdatesEnv();
    const { FakeStripe } = fakeStripeCtor();
    const res = mockRes();
    await digitalSession.makeHandler(FakeStripe)(
      { method: "POST", body: { edition: "mac", updates: true, code: "FRIEND" } }, res);
    assert.strictEqual(res.statusCode, 400);
  });
});

describe("combined digital session params", () => {
  test("subscription mode without customer_creation or payment_intent_data", () => {
    setUpdatesEnv();
    const p = buildCombinedDigitalSessionParams(
      "mac", "price_mac", "price_updates", "coupon_updates_10", "https://ex.test");
    assert.strictEqual(p.mode, "subscription");
    assert.strictEqual(p.ui_mode, "form");
    assert.strictEqual(p.customer_creation, undefined);
    assert.strictEqual(p.payment_intent_data, undefined);
    assert.deepStrictEqual(p.discounts, [{ coupon: "coupon_updates_10" }]);
    assert.strictEqual(p.metadata.updates, "attach");
    assert.strictEqual(p.subscription_data.metadata.owner_kind, "combined");
    assert.match(p.return_url, /updates=1$/);
    assert.doesNotMatch(p.return_url, /success_url/);
  });
});

describe("updates add link token (u1)", () => {
  test("PA contract test vector", () => {
    const secret = "example-secret";
    const cs = "cs_test_a1B2c3";
    const x = 1798038000;
    const t = "1798038000.aPR2vTF9zacoWo1B6k3L4rw_EvJDSRjsm-vVwwjwQeY";
    assert.strictEqual(formatUpdatesAddToken(secret, cs, x), t);
    const ok = verifyUpdatesAddToken(cs, t, secret, x);
    assert.deepStrictEqual(ok, { ok: true, sessionId: cs, expiresAt: x });
    assert.strictEqual(verifyUpdatesAddToken(cs, t, secret, x + 1).reason, "expired");
    assert.strictEqual(verifyUpdatesAddToken(cs, t + "x", secret, x).reason, "bad_token");
  });
});

describe("7-day add window", () => {
  test("edges at ±60s", () => {
    const created = 1_000_000;
    const window = config.UPDATES_ADD_WINDOW_DAYS * 86400;
    assert.strictEqual(withinAddWindow(created, created + window - 60), true);
    assert.strictEqual(withinAddWindow(created, created + window + 60), false);
  });
});

describe("validateBaseForUpdatesAdd", () => {
  test("rejects combined base session", async () => {
    const now = 2_000_000;
    const session = {
      id: "cs_1", status: "complete", payment_status: "paid", created: now - 100,
      mode: "subscription",
      metadata: { product_line: "digital", edition: "mac", updates: "attach" },
    };
    const { FakeStripe } = fakeStripeCtor({ retrieveResult: session });
    const r = await validateBaseForUpdatesAdd(new FakeStripe("sk_test"), "cs_1", { nowUnix: now });
    assert.strictEqual(r.ok, false);
  });
});

describe("entitlement subscription and void branches", () => {
  test("refunded combined subscription invoice denies download", async () => {
    const session = {
      id: "cs_sub",
      status: "complete",
      payment_status: "paid",
      mode: "subscription",
      metadata: { product_line: "digital", edition: "mac", updates: "attach", release: "1.5.1" },
      invoice: "in_1",
      subscription: "sub_1",
      created: 1,
    };
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: session,
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_inv" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_inv", latest_charge: { refunded: true, disputed: false } }),
      subscriptionsRetrieve: { id: "sub_1", status: "active", metadata: {}, items: { data: [] } },
    });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({
      subject: { type: "checkout_session", id: "cs_sub" },
      asset: { kind: "base", edition: "mac" },
    });
    assert.strictEqual(v.allowed, false);
    assert.strictEqual(v.reason, "refunded");
  });
  test("any updates_void value clears Updates (refunded, base_refunded, dispute_lost)", async () => {
    for (const voidReason of ["refunded", "base_refunded", "dispute_lost", "custom"]) {
      const session = {
        id: "cs_d",
        status: "complete",
        payment_status: "paid",
        mode: "payment",
        customer: "cus_1",
        metadata: { product_line: "digital", edition: "mac", release: "1.5.1" },
        payment_intent: { id: "pi_1", latest_charge: { refunded: false, disputed: false } },
        created: 1,
      };
      const { FakeStripe } = fakeStripeCtor({
        retrieveResult: session,
        subscriptionsList: {
          data: [{
            id: "sub_u", status: "active", metadata: { product_line: "updates", updates_void: voidReason },
          }],
        },
      });
      const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({
        subject: { type: "checkout_session", id: "cs_d" },
        asset: { kind: "base", edition: "mac" },
      });
      assert.strictEqual(v.updates.state, "none", voidReason);
    }
  });
});

describe("download upgrade log and interstitial", () => {
  const NOW = new Date("2027-08-01T12:00:00Z");
  function link(edition = "mac") {
    const secret = "test-secret-32chars-minimum!!!!!";
    process.env.DOWNLOAD_LINK_SECRET = secret;
    const expiry = Math.floor(NOW.getTime() / 1000) + 3600;
    const t = linkToken(secret, "cs_dl", edition, expiry);
    return { s: "cs_dl", e: edition, x: String(expiry), t };
  }

  test("interstitial without go; HEAD does not log", async () => {
    setUpdatesEnv();
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    process.env.R2_ACCOUNT_ID = "a";
    process.env.R2_ACCESS_KEY_ID = "b";
    process.env.R2_SECRET_ACCESS_KEY = "c";
    process.env.R2_BUCKET = "bucket";
    const session = {
      id: "cs_dl", status: "complete", payment_status: "paid", mode: "subscription",
      metadata: { product_line: "digital", edition: "mac", updates: "attach", release: "1.5.1" },
      invoice: "in_1", subscription: "sub_log", created: 1,
    };
    const { FakeStripe, calls } = fakeStripeCtor({
      retrieveResult: session,
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { refunded: false } }),
      subscriptionsRetrieve: {
        id: "sub_log", status: "active", metadata: {}, items: { data: [{ current_period_end: 2e9 }] },
      },
    });
    const manifest = fixtureLapsedManifest();
    const h = download.makeHandler({
      Stripe: FakeStripe,
      now: () => NOW,
      presign: () => "https://r2.example/file.zip",
      manifestLoader: () => manifest,
      entitlementsFor: () => new StripeSessionEntitlements(new FakeStripe("k")),
    });
    const res = mockRes();
    await h({ method: "GET", url: "/api/download", query: link() }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.match(String(res.body), /Download DoBi 1\.7\.0/);
    assert.strictEqual(calls.subscriptionsUpdate, undefined);

    const head = mockRes();
    await h({ method: "HEAD", url: "/api/download", query: link() }, head);
    assert.strictEqual(head.statusCode, 200);
    assert.strictEqual(calls.subscriptionsUpdate, undefined);
  });

  test("go=1 logs upgrade; failed write returns unavailable", async () => {
    setUpdatesEnv();
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    process.env.R2_ACCOUNT_ID = "a";
    process.env.R2_ACCESS_KEY_ID = "b";
    process.env.R2_SECRET_ACCESS_KEY = "c";
    process.env.R2_BUCKET = "bucket";
    const session = {
      id: "cs_dl", status: "complete", payment_status: "paid", mode: "subscription",
      metadata: { product_line: "digital", edition: "mac", updates: "attach", release: "1.5.1" },
      invoice: "in_1", subscription: "sub_log", created: 1,
    };
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: session,
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { refunded: false } }),
      subscriptionsRetrieve: { id: "sub_log", status: "active", metadata: {} },
      subscriptionUpdateError: new Error("stripe down"),
    });
    const manifest = fixtureLapsedManifest();
    const h = download.makeHandler({
      Stripe: FakeStripe,
      now: () => NOW,
      presign: () => "https://r2.example/file.zip",
      manifestLoader: () => manifest,
      entitlementsFor: () => new StripeSessionEntitlements(new FakeStripe("k")),
    });
    const q = link();
    q.go = "1";
    const res = mockRes();
    await h({ method: "GET", url: "/api/download", query: q }, res);
    assert.strictEqual(res.statusCode, 503);
  });
});

describe("SSD fallback metadata", () => {
  test("product_line ssd only when Updates flag on", () => {
    process.env.STRIPE_PRICE_SSD_MAC = "price_ssd";
    const off = embeddedSession.buildSessionParams("mac", "price_ssd", "https://ex.test");
    assert.deepStrictEqual(off.metadata, { platform: "mac" });
    process.env.UPDATES_ENABLED = "1";
    const on = embeddedSession.buildSessionParams("mac", "price_ssd", "https://ex.test");
    assert.deepStrictEqual(on.metadata, { platform: "mac", product_line: "ssd" });
  });
});

describe("standalone updates session params", () => {
  test("matches plan metadata keys", () => {
    const p = buildStandaloneUpdatesSessionParams({
      origin: "https://ex.test",
      updatesPriceId: "price_u",
      couponId: "coup_10",
      edition: "mac-ssd",
      ownerKind: "stripe_ssd",
      baseLine: "1.5",
      ownerRef: "cs_base",
      ownerPi: "pi_base",
      customerId: "cus_1",
      firstYear: true,
    });
    assert.strictEqual(p.metadata.product_line, "updates");
    assert.strictEqual(p.metadata.owner_kind, "stripe_ssd");
    assert.strictEqual(p.metadata.owner_pi, "pi_base");
    assert.strictEqual(p.metadata.price_kind, "first_year_29");
    assert.strictEqual(p.automatic_tax.enabled, false);
  });
});

describe("Vercel function count after slice 3", () => {
  test("at most 12 api functions", () => {
    const root = path.join(__dirname, "..", "api");
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      if (d.name.startsWith("_") || d.name.startsWith(".")) return [];
      const p = path.join(dir, d.name);
      return d.isDirectory() ? walk(p) : (/\.(js|mjs|cjs|ts)$/.test(d.name) ? [p] : []);
    });
    const fns = walk(root);
    assert.ok(fns.length <= 12, `count ${fns.length}: ${fns.map((f) => path.relative(root, f)).join(", ")}`);
  });
});