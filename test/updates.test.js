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
const {
  StripeSessionEntitlements,
  resolveUpdatesState,
  updatesLinePeriodEndIso,
  pickUpdatesSubscription,
  isUpdatesInvoiceLine,
  isUpdatesLineCovered,
  updatesLineOnInvoice,
  updatesLinesOnInvoice,
  creditedCentsOnUpdatesInvoice,
  listAllCreditNotes,
  entireInvoiceIsUpdatesPrice,
  creditNoteLineNetCents,
} = require("../api/_digital/entitlement");
const updatesSessionHandler = require("../api/create-updates-session");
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
  process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
}

function updatesAddToken(sessionId, createdUnix, secret = process.env.DOWNLOAD_LINK_SECRET) {
  const x = createdUnix + config.UPDATES_ADD_WINDOW_DAYS * 86400;
  return formatUpdatesAddToken(secret, sessionId, x);
}

function fakeStripeCtor(hooks = {}) {
  const calls = { create: [], retrieve: [], update: [], list: { subscriptions: [], invoicePayments: [], creditNotes: [] }, invoices: {}, paymentIntents: {}, subscriptions: {} };
  class FakeStripe {
    constructor(key, opts) { this.key = key; this.opts = opts; }
    get checkout() {
      return {
        sessions: {
          create: async (params, opts) => {
            calls.create.push(params);
            if (opts && opts.idempotencyKey) {
              calls.createIdempotency = calls.createIdempotency || [];
              calls.createIdempotency.push(opts.idempotencyKey);
            }
            return hooks.createResult || { client_secret: "cs_sec" };
          },
          retrieve: async (id, opts) => {
            calls.retrieve.push({ id, opts });
            if (hooks.retrieveError) throw hooks.retrieveError;
            return hooks.retrieveResult;
          },
          update: async (id, params) => {
            calls.update.push({ id, params });
            if (hooks.updateError) throw hooks.updateError;
            return hooks.updateResult || { id, client_secret: "cs_sec", ...params };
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
        list: async (params) => {
          calls.list.invoices = calls.list.invoices || [];
          calls.list.invoices.push(params);
          if (typeof hooks.invoicesList === "function") return hooks.invoicesList(params);
          return hooks.invoicesListResult || { data: [] };
        },
      };
    }
    get creditNotes() {
      return {
        list: async (params) => {
          calls.list.creditNotes.push(params);
          if (typeof hooks.creditNotesList === "function") return hooks.creditNotesList(params);
          return hooks.creditNotesList || { data: [] };
        },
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

function paidUpdatesInvoice(periodEndIso, opts = {}) {
  const end = Math.floor(Date.parse(periodEndIso) / 1000);
  return {
    id: opts.id || "in_updates",
    status: "paid",
    created: opts.created ?? 500,
    lines: {
      data: [{
        id: opts.lineId || "il_updates",
        amount: opts.amount ?? 3900,
        discount_amounts: opts.discount_amounts,
        metadata: opts.lineMetadata,
        pricing: { price_details: { price: "price_updates" } },
        period: { end },
      }],
    },
  };
}

function invoicesListHooks(paidInvoices, { openLatest } = {}) {
  const paid = Array.isArray(paidInvoices) ? paidInvoices : [paidInvoices];
  return {
    invoicesList: (params) => {
      if (params.status === "paid") return { data: paid.slice() };
      const all = [];
      if (openLatest) all.push(openLatest);
      all.push(...paid);
      all.sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
      return { data: all };
    },
  };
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
  test("digital session still succeeds if add_t return_url update fails", async () => {
    setUpdatesEnv();
    process.env.DIGITAL_CHECKOUT_ENABLED = "1";
    const { FakeStripe } = fakeStripeCtor({
      createResult: { client_secret: "sec", id: "cs_new", created: 1_700_000 },
      updateError: new Error("update blocked"),
    });
    const res = mockRes();
    await digitalSession.makeHandler(FakeStripe)(
      { method: "POST", body: { edition: "mac" }, headers: { host: "www.dobi.guide" } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.clientSecret, "sec");
  });

  test("updates true ignored when flag off (normal payment session)", async () => {
    setBaseEnv();
    process.env.DIGITAL_CHECKOUT_ENABLED = "1";
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    const { FakeStripe, calls } = fakeStripeCtor({
      createResult: { client_secret: "sec", id: "cs_new", created: 1_700_000 },
    });
    const res = mockRes();
    await digitalSession.makeHandler(FakeStripe)(
      { method: "POST", body: { edition: "mac", updates: true }, headers: { host: "www.dobi.guide" } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(calls.create[0].mode, "payment");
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
  test("created+7d inside, +1s outside", () => {
    const created = 2_500_000;
    const window = 7 * 86400;
    assert.strictEqual(withinAddWindow(created, created + window), true);
    assert.strictEqual(withinAddWindow(created, created + window + 1), false);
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

describe("pickUpdatesSubscription", () => {
  test("skips void, prefers active/trialing, then newest lapsed", () => {
    const session = { mode: "payment" };
    const listed = {
      data: [
        { id: "sub_void", status: "active", created: 300, metadata: { product_line: "updates", updates_void: "yes" } },
        { id: "sub_lapsed_new", status: "canceled", created: 250, metadata: { product_line: "updates" } },
        { id: "sub_lapsed_old", status: "past_due", created: 200, metadata: { product_line: "updates" } },
        { id: "sub_active", status: "active", created: 100, metadata: { product_line: "updates" } },
      ],
    };
    assert.strictEqual(pickUpdatesSubscription(listed, session).id, "sub_active");
    const onlyLapsed = {
      data: [
        { id: "sub_lapsed_old", status: "canceled", created: 100, metadata: { product_line: "updates" } },
        { id: "sub_lapsed_new", status: "past_due", created: 200, metadata: { product_line: "updates" } },
      ],
    };
    assert.strictEqual(pickUpdatesSubscription(onlyLapsed, session).id, "sub_lapsed_new");
  });
});

describe("flag-off download entitlement", () => {
  test("succeeds without subscriptions.list even when customer present", async () => {
    setBaseEnv();
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    process.env.R2_ACCOUNT_ID = "a";
    process.env.R2_ACCESS_KEY_ID = "b";
    process.env.R2_SECRET_ACCESS_KEY = "c";
    process.env.R2_BUCKET = "bucket";
    const secret = process.env.DOWNLOAD_LINK_SECRET;
    const NOW = new Date("2026-12-01T12:00:00Z");
    const expiry = Math.floor(NOW.getTime() / 1000) + 3600;
    const q = {
      s: "cs_flagoff", e: "mac", x: String(expiry),
      t: linkToken(secret, "cs_flagoff", "mac", expiry),
    };
    const session = {
      id: "cs_flagoff", status: "complete", payment_status: "paid", mode: "payment",
      customer: "cus_throw",
      metadata: { product_line: "digital", edition: "mac", release: "1.5.1" },
      payment_intent: { id: "pi_1", latest_charge: { refunded: false, disputed: false } },
      created: 1,
    };
    const { FakeStripe, calls } = fakeStripeCtor({
      retrieveResult: session,
      subscriptionsList: () => { throw new Error("subscriptions.list must not run"); },
    });
    const h = download.makeHandler({
      Stripe: FakeStripe,
      now: () => NOW,
      presign: () => "https://r2.example/file.zip",
    });
    const res = mockRes();
    await h({ method: "GET", url: "/download", query: q }, res);
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(calls.list.subscriptions.length, 0);
    const expand = calls.retrieve[0] && calls.retrieve[0].opts && calls.retrieve[0].opts.expand;
    assert.deepStrictEqual(expand, ["payment_intent.latest_charge"]);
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
    const t = linkToken(secret, "cs_base", edition, expiry);
    return { s: "cs_base", e: edition, x: String(expiry), t };
  }

  function standaloneSubscriberSession() {
    return {
      id: "cs_base", status: "complete", payment_status: "paid", mode: "payment",
      customer: "cus_1",
      metadata: { product_line: "digital", edition: "mac", release: "1.5.1" },
      payment_intent: { id: "pi_base", latest_charge: { id: "ch_1", refunded: false, disputed: false } },
      created: 1,
    };
  }

  test("interstitial without go; HEAD does not log", async () => {
    setUpdatesEnv();
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    process.env.R2_ACCOUNT_ID = "a";
    process.env.R2_ACCESS_KEY_ID = "b";
    process.env.R2_SECRET_ACCESS_KEY = "c";
    process.env.R2_BUCKET = "bucket";
    const session = standaloneSubscriberSession();
    const paidInv = paidUpdatesInvoice("2028-01-01T00:00:00.000Z");
    const { FakeStripe, calls } = fakeStripeCtor({
      retrieveResult: session,
      subscriptionsList: {
        data: [{ id: "sub_updates", status: "active", metadata: { product_line: "updates" } }],
      },
      subscriptionsRetrieve: { id: "sub_updates", status: "active", metadata: { product_line: "updates" } },
      ...invoicesListHooks(paidInv),
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_up", latest_charge: { refunded: false, amount_refunded: 0 } }),
    });
    const manifest = fixtureLapsedManifest();
    const entStripe = new FakeStripe("k");
    const h = download.makeHandler({
      Stripe: FakeStripe,
      now: () => NOW,
      presign: () => "https://r2.example/file.zip",
      manifestLoader: () => manifest,
      entitlementsFor: () => new StripeSessionEntitlements(entStripe),
    });
    const res = mockRes();
    const q = link();
    await h({ method: "GET", url: "/api/download", query: q }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.match(String(res.body), /Download DoBi 1\.7\.0/);
    const continueHref = download.continueDownloadUrl(
      { sessionId: q.s, edition: q.e, expiresAt: Number(q.x) }, q.t);
    assert.ok(String(res.body).includes(continueHref), `expected body to include ${continueHref}`);
    assert.strictEqual(calls.subscriptionsUpdate, undefined);

    const head = mockRes();
    await h({ method: "HEAD", url: "/api/download", query: link() }, head);
    assert.strictEqual(head.statusCode, 200);
    assert.strictEqual(head.headers.location, undefined);
    assert.strictEqual(calls.subscriptionsUpdate, undefined);
  });

  test("standalone subscriber go=1 writes mark on listed subscription then presigns", async () => {
    setUpdatesEnv();
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    process.env.R2_ACCOUNT_ID = "a";
    process.env.R2_ACCESS_KEY_ID = "b";
    process.env.R2_SECRET_ACCESS_KEY = "c";
    process.env.R2_BUCKET = "bucket";
    const session = standaloneSubscriberSession();
    const presignCalls = [];
    const paidInv = paidUpdatesInvoice("2028-01-01T00:00:00.000Z");
    const { FakeStripe, calls } = fakeStripeCtor({
      retrieveResult: session,
      subscriptionsList: {
        data: [{ id: "sub_updates", status: "active", metadata: { product_line: "updates" } }],
      },
      subscriptionsRetrieve: { id: "sub_updates", status: "active", metadata: {} },
      ...invoicesListHooks(paidInv),
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_up", latest_charge: { refunded: false, amount_refunded: 0 } }),
    });
    const manifest = fixtureLapsedManifest();
    const h = download.makeHandler({
      Stripe: FakeStripe,
      now: () => NOW,
      presign: (args) => { presignCalls.push(args); return "https://r2.example/file.zip"; },
      manifestLoader: () => manifest,
      entitlementsFor: () => new StripeSessionEntitlements(new FakeStripe("k")),
    });
    const q = link();
    q.go = "1";
    const res = mockRes();
    await h({ method: "GET", url: "/api/download", query: q }, res);
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(calls.subscriptionsUpdate.length, 1);
    assert.strictEqual(calls.subscriptionsUpdate[0].id, "sub_updates");
    assert.strictEqual(presignCalls.length, 1);
  });

  test("HEAD with go=1 still does not presign beyond-line", async () => {
    setUpdatesEnv();
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    process.env.R2_ACCOUNT_ID = "a";
    process.env.R2_ACCESS_KEY_ID = "b";
    process.env.R2_SECRET_ACCESS_KEY = "c";
    process.env.R2_BUCKET = "bucket";
    const session = standaloneSubscriberSession();
    const paidInv = paidUpdatesInvoice("2028-01-01T00:00:00.000Z");
    const { FakeStripe, calls } = fakeStripeCtor({
      retrieveResult: session,
      subscriptionsList: {
        data: [{ id: "sub_updates", status: "active", metadata: { product_line: "updates" } }],
      },
      ...invoicesListHooks(paidInv),
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_up", latest_charge: { refunded: false, amount_refunded: 0 } }),
    });
    const h = download.makeHandler({
      Stripe: FakeStripe,
      now: () => NOW,
      presign: () => "https://r2.example/file.zip",
      manifestLoader: () => fixtureLapsedManifest(),
      entitlementsFor: () => new StripeSessionEntitlements(new FakeStripe("k")),
    });
    const q = link();
    q.go = "1";
    const res = mockRes();
    await h({ method: "HEAD", url: "/api/download", query: q }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers.location, undefined);
    assert.strictEqual(calls.subscriptionsUpdate, undefined);
  });

  test("go=1 logs upgrade; failed write returns unavailable", async () => {
    setUpdatesEnv();
    process.env.DOWNLOAD_LINK_SECRET = "test-secret-32chars-minimum!!!!!";
    process.env.R2_ACCOUNT_ID = "a";
    process.env.R2_ACCESS_KEY_ID = "b";
    process.env.R2_SECRET_ACCESS_KEY = "c";
    process.env.R2_BUCKET = "bucket";
    const session = standaloneSubscriberSession();
    const paidInv = paidUpdatesInvoice("2028-01-01T00:00:00.000Z");
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: session,
      subscriptionsList: {
        data: [{ id: "sub_updates", status: "active", metadata: { product_line: "updates" } }],
      },
      subscriptionsRetrieve: { id: "sub_updates", status: "active", metadata: {} },
      ...invoicesListHooks(paidInv),
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_up", latest_charge: { refunded: false, amount_refunded: 0 } }),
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

describe("SSD embedded add_t return_url", () => {
  test("stamps add_t when Updates flag on", async () => {
    setUpdatesEnv();
    process.env.STRIPE_PRICE_SSD_MAC = "price_ssd";
    const { FakeStripe, calls } = fakeStripeCtor({
      createResult: { client_secret: "sec", id: "cs_ssd", created: 1_800_000 },
    });
    const res = mockRes();
    await embeddedSession.makeHandler(FakeStripe)(
      { method: "POST", body: { platform: "mac" }, headers: { host: "www.dobi.guide" } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(calls.update.length, 1);
    assert.match(calls.update[0].params.return_url, /add_t=/);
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

describe("resolveUpdatesState invoice entitlement", () => {
  function stripeWithSub(sub, invoiceHooks, extra = {}) {
    return fakeStripeCtor({
      subscriptionsRetrieve: sub,
      subscriptionsList: { data: [sub] },
      invoicePaymentsList: extra.invoicePaymentsList || { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: extra.paymentIntentsRetrieve
        || (() => ({ id: "pi_up", latest_charge: { refunded: false, amount_refunded: 0 } })),
      creditNotesList: extra.creditNotesList,
      ...invoiceHooks,
    });
  }

  test("active with no paid invoices => none (base line only)", async () => {
    setUpdatesEnv();
    const sub = { id: "sub_1", status: "active", created: 1, metadata: { product_line: "updates" } };
    const { FakeStripe } = stripeWithSub(sub, { invoicesList: () => ({ data: [] }) });
    const r = await resolveUpdatesState(new FakeStripe("k"), { customer: "cus_1", mode: "payment" });
    assert.strictEqual(r.state, "none");
  });

  test("trialing with no paid invoices => none", async () => {
    setUpdatesEnv();
    const sub = { id: "sub_1", status: "trialing", created: 1, metadata: { product_line: "updates" } };
    const { FakeStripe } = stripeWithSub(sub, { invoicesList: () => ({ data: [] }) });
    const r = await resolveUpdatesState(new FakeStripe("k"), { customer: "cus_1", mode: "payment" });
    assert.strictEqual(r.state, "none");
  });

  test("latest paid credited => lapsed from older uncovered line", async () => {
    setUpdatesEnv();
    const olderEnd = "2026-06-01T00:00:00.000Z";
    const newer = paidUpdatesInvoice("2028-01-01T00:00:00.000Z", { id: "in_new", created: 200, lineId: "il_new" });
    const older = paidUpdatesInvoice(olderEnd, { id: "in_old", created: 100, lineId: "il_old" });
    const sub = { id: "sub_1", status: "active", created: 1, metadata: { product_line: "updates" } };
    const { FakeStripe } = stripeWithSub(sub, invoicesListHooks([newer, older]), {
      creditNotesList: (params) => (params.invoice === "in_new"
        ? { data: [{ status: "issued", lines: { data: [{ invoice_line_item: "il_new", amount: 3900 }] } }] }
        : { data: [] }),
    });
    const r = await resolveUpdatesState(new FakeStripe("k"), { customer: "cus_1", mode: "payment" });
    assert.strictEqual(r.state, "lapsed");
    assert.strictEqual(r.paidThrough, olderEnd);
  });

  test("active with open latest invoice => lapsed from last paid uncovered", async () => {
    setUpdatesEnv();
    const paidEnd = "2027-04-01T00:00:00.000Z";
    const paid = paidUpdatesInvoice(paidEnd, { created: 100 });
    const open = {
      id: "in_open", status: "open", created: 300,
      lines: { data: [{ id: "il_o", amount: 3900, pricing: { price_details: { price: "price_updates" } }, period: { end: 9e9 } }] },
    };
    const sub = { id: "sub_1", status: "active", created: 1, metadata: { product_line: "updates" } };
    const { FakeStripe } = stripeWithSub(sub, invoicesListHooks(paid, { openLatest: open }));
    const r = await resolveUpdatesState(new FakeStripe("k"), { customer: "cus_1", mode: "payment" });
    assert.strictEqual(r.state, "lapsed");
    assert.strictEqual(r.paidThrough, paidEnd);
  });

  test("past_due with newer paid credited => older uncovered paidThrough", async () => {
    setUpdatesEnv();
    const paidEnd = "2027-01-01T00:00:00.000Z";
    const older = paidUpdatesInvoice(paidEnd, { id: "in_old", created: 100, lineId: "il_old" });
    const newerCredited = paidUpdatesInvoice("2028-06-01T00:00:00.000Z", { id: "in_new", created: 200, lineId: "il_new" });
    const sub = { id: "sub_1", status: "past_due", created: 1, metadata: { product_line: "updates" } };
    const { FakeStripe } = stripeWithSub(sub, invoicesListHooks([newerCredited, older]), {
      creditNotesList: (params) => (params.invoice === "in_new"
        ? { data: [{ status: "issued", lines: { data: [{ invoice_line_item: "il_new", amount: 3900 }] } }] }
        : { data: [] }),
    });
    const r = await resolveUpdatesState(new FakeStripe("k"), { customer: "cus_1", mode: "payment" });
    assert.strictEqual(r.state, "lapsed");
    assert.strictEqual(r.paidThrough, paidEnd);
  });

  test("ignores digital-priced line with updates metadata", () => {
    setUpdatesEnv();
    const inv = {
      id: "in_x", status: "paid",
      lines: {
        data: [{
          amount: 3900,
          metadata: { product_line: "updates" },
          pricing: { price_details: { price: "price_mac" } },
          period: { end: Math.floor(Date.parse("2029-01-01") / 1000) },
        }],
      },
    };
    assert.strictEqual(isUpdatesInvoiceLine(inv.lines.data[0], "price_updates"), false);
    assert.strictEqual(updatesLineOnInvoice(inv, "price_updates"), null);
  });

  test("combined invoice partial refund does not cover Updates line", async () => {
    setUpdatesEnv();
    const paidEnd = "2027-01-01T00:00:00.000Z";
    const paidTs = Math.floor(Date.parse(paidEnd) / 1000);
    const combinedInv = {
      id: "in_paid", status: "paid", created: 100,
      lines: {
        data: [
          { id: "il_base", amount: 6900, pricing: { price_details: { price: "price_mac" } }, period: { end: paidTs + 999999 } },
          { id: "il_up", amount: 3900, pricing: { price_details: { price: "price_updates" } }, period: { end: paidTs } },
        ],
      },
    };
    const stripeHooks = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 6900 } }),
    });
    const stripe = new stripeHooks.FakeStripe("k");
    const covered = await isUpdatesLineCovered(stripe, combinedInv, "price_updates");
    assert.strictEqual(covered, false);
  });

  test("past_due uses Updates line on latest paid invoice not current period end", async () => {
    setUpdatesEnv();
    const paidEnd = "2027-01-01T00:00:00.000Z";
    const paidTs = Math.floor(Date.parse(paidEnd) / 1000);
    const combinedInv = {
      id: "in_paid", status: "paid", created: 100,
      lines: {
        data: [
          {
            amount: 6900,
            pricing: { price_details: { price: "price_mac" } },
            period: { end: paidTs + 999999 },
          },
          {
            amount: 3900,
            discount_amounts: [{ amount: 1000 }],
            pricing: { price_details: { price: "price_updates" } },
            period: { end: paidTs },
          },
        ],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      subscriptionsRetrieve: { id: "sub_1", status: "past_due", metadata: { product_line: "updates" } },
      invoicesListResult: { data: [combinedInv] },
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { refunded: false, amount_refunded: 0 } }),
    });
    const stripe = new FakeStripe("k");
    const session = { customer: "cus_1", mode: "payment", subscription: "sub_1" };
    const r = await resolveUpdatesState(stripe, session);
    assert.strictEqual(r.state, "lapsed");
    assert.strictEqual(r.paidThrough, paidEnd);
    const stripePeriod = new FakeStripe("k");
    assert.strictEqual(await updatesLinePeriodEndIso(stripePeriod, combinedInv, "price_updates"), paidEnd);
  });
});

describe("create-updates-session auth and handler", () => {
  test("rejects bare from without signed u1 token", async () => {
    setUpdatesEnv();
    const { FakeStripe } = fakeStripeCtor({ retrieveResult: { id: "cs_add" } });
    const res = mockRes();
    await updatesSessionHandler.makeHandler(FakeStripe)(
      { method: "POST", body: { from: "cs_add" }, headers: {} }, res);
    assert.strictEqual(res.statusCode, 400);
  });
});

describe("create-updates-session handler pricing window", () => {
  const BASE_CREATED = 1_000_000;

  function paidBase(created = BASE_CREATED) {
    return {
      id: "cs_add",
      status: "complete",
      payment_status: "paid",
      mode: "payment",
      created,
      customer: "cus_add",
      metadata: { product_line: "digital", edition: "mac", release: "1.5.1" },
      payment_intent: { id: "pi_add", latest_charge: { refunded: false, disputed: false } },
    };
  }

  test("allowedCountries US only blocks CA on add checkout path", () => {
    const { countryAllowed } = require("../static/checkout-country");
    assert.strictEqual(countryAllowed("CA", ["US"]), false);
    assert.strictEqual(countryAllowed("US", ["US"]), true);
  });

  test("inside 7 days applies coupon and first_year_29", async () => {
    setUpdatesEnv();
    const now = BASE_CREATED + 3600;
    const t = updatesAddToken("cs_add", BASE_CREATED);
    const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: paidBase() });
    const res = mockRes();
    const origNow = Date.now;
    Date.now = () => now * 1000;
    try {
      await updatesSessionHandler.makeHandler(FakeStripe)(
        { method: "POST", body: { from: "cs_add", t }, headers: {} }, res);
    } finally {
      Date.now = origNow;
    }
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.allowedCountries, ["US"]);
    const p = calls.create[0];
    assert.deepStrictEqual(p.discounts, [{ coupon: "coupon_updates_10" }]);
    assert.strictEqual(p.metadata.price_kind, "first_year_29");
    assert.strictEqual(calls.createIdempotency[0], "updates-add-cs_add-first_year_29");
  });

  test("after 7 days + 60s is standard_39 without coupon", async () => {
    setUpdatesEnv();
    const now = BASE_CREATED + 7 * 86400 + 60;
    const t = formatUpdatesAddToken(process.env.DOWNLOAD_LINK_SECRET, "cs_add", now + 3600);
    const { FakeStripe, calls } = fakeStripeCtor({ retrieveResult: paidBase() });
    const res = mockRes();
    const origNow = Date.now;
    Date.now = () => now * 1000;
    try {
      await updatesSessionHandler.makeHandler(FakeStripe)(
        { method: "POST", body: { from: "cs_add", t }, headers: {} }, res);
    } finally {
      Date.now = origNow;
    }
    assert.strictEqual(res.statusCode, 200);
    const p = calls.create[0];
    assert.strictEqual(p.discounts, undefined);
    assert.strictEqual(p.metadata.price_kind, "standard_39");
    assert.strictEqual(calls.createIdempotency[0], "updates-add-cs_add-standard_39");
  });

  test("refunded base and active subscription are refused", async () => {
    setUpdatesEnv();
    const t = updatesAddToken("cs_add", BASE_CREATED);
    const refunded = paidBase();
    refunded.payment_intent.latest_charge.refunded = true;
    const { FakeStripe } = fakeStripeCtor({ retrieveResult: refunded });
    let res = mockRes();
    await updatesSessionHandler.makeHandler(FakeStripe)(
      { method: "POST", body: { from: "cs_add", t }, headers: {} }, res);
    assert.strictEqual(res.statusCode, 400);

    const { FakeStripe: FS2 } = fakeStripeCtor({
      retrieveResult: paidBase(),
      subscriptionsList: { data: [{ id: "sub_x", status: "active", metadata: { product_line: "updates" } }] },
    });
    res = mockRes();
    const nowInWindow = BASE_CREATED + 3600;
    const origNow2 = Date.now;
    Date.now = () => nowInWindow * 1000;
    try {
      await updatesSessionHandler.makeHandler(FS2)(
        { method: "POST", body: { from: "cs_add", t }, headers: {} }, res);
    } finally {
      Date.now = origNow2;
    }
    assert.strictEqual(res.statusCode, 400);
  });

  test("open dispute on base rejects add like download", async () => {
    setUpdatesEnv();
    const now = BASE_CREATED + 3600;
    const t = updatesAddToken("cs_add", BASE_CREATED);
    const base = paidBase();
    base.payment_intent.latest_charge.disputed = true;
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: base,
      disputes: { data: [{ status: "needs_response" }], has_more: false },
    });
    const res = mockRes();
    const origNow = Date.now;
    Date.now = () => now * 1000;
    try {
      await updatesSessionHandler.makeHandler(FakeStripe)(
        { method: "POST", body: { from: "cs_add", t }, headers: {} }, res);
    } finally {
      Date.now = origNow;
    }
    assert.strictEqual(res.statusCode, 400);
  });
});

describe("entitlement fail-closed branches", () => {
  test("subscription session without resolvable invoice charge denies unavailable", async () => {
    setUpdatesEnv();
    const session = {
      id: "cs_sub",
      status: "complete",
      payment_status: "paid",
      mode: "subscription",
      invoice: "in_x",
      metadata: { product_line: "digital", edition: "mac", release: "1.5.1", updates: "attach" },
    };
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: session,
      invoicePaymentsList: { data: [] },
    });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({
      subject: { type: "checkout_session", id: "cs_sub" },
      asset: { kind: "base", edition: "mac" },
    });
    assert.strictEqual(v.allowed, false);
    assert.strictEqual(v.reason, "unavailable");
  });

  test("updates checkout session without owner_pi denies", async () => {
    setUpdatesEnv();
    const session = {
      id: "cs_up",
      status: "complete",
      payment_status: "paid",
      mode: "subscription",
      metadata: { product_line: "updates", edition: "mac", base_line: "1.5", release: "1.5.1" },
      subscription: "sub_u",
    };
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: session,
      subscriptionsRetrieve: { id: "sub_u", status: "active", metadata: { product_line: "updates" } },
      invoicesListResult: { data: [] },
    });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({
      subject: { type: "checkout_session", id: "cs_up" },
      asset: { kind: "base", edition: "mac" },
    });
    assert.strictEqual(v.allowed, false);
    assert.strictEqual(v.reason, "unavailable");
  });

  test("owner payment intent without charge denies unavailable", async () => {
    setUpdatesEnv();
    const session = {
      id: "cs_up",
      status: "complete",
      payment_status: "paid",
      mode: "subscription",
      metadata: { product_line: "updates", edition: "mac", base_line: "1.5", release: "1.5.1", owner_pi: "pi_own" },
    };
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: session,
      paymentIntentsRetrieve: () => ({ id: "pi_own", latest_charge: null }),
    });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({
      subject: { type: "checkout_session", id: "cs_up" },
      asset: { kind: "base", edition: "mac" },
    });
    assert.strictEqual(v.allowed, false);
    assert.strictEqual(v.reason, "unavailable");
  });

  test("flag off rejects updates product_line sessions", async () => {
    setBaseEnv();
    const session = {
      id: "cs_up",
      status: "complete",
      payment_status: "paid",
      mode: "subscription",
      metadata: { product_line: "updates", edition: "mac", release: "1.5.1" },
      payment_intent: { id: "pi_1", latest_charge: { refunded: false, disputed: false } },
    };
    const { FakeStripe } = fakeStripeCtor({ retrieveResult: session });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({
      subject: { type: "checkout_session", id: "cs_up" },
      asset: { kind: "base", edition: "mac" },
    });
    assert.strictEqual(v.allowed, false);
    assert.strictEqual(v.reason, "not_digital");
  });

  test("fully refunded first Updates invoice clears Updates state", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_first", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_ref",
          amount: 3900,
          discount_amounts: [{ amount: 1000 }],
          pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const session = {
      id: "cs_d", status: "complete", payment_status: "paid", mode: "payment", customer: "cus_1",
      metadata: { product_line: "digital", edition: "mac", release: "1.5.1" },
      payment_intent: { id: "pi_1", latest_charge: { refunded: false } },
    };
    const { FakeStripe } = fakeStripeCtor({
      retrieveResult: session,
      subscriptionsList: { data: [{ id: "sub_u", status: "active", metadata: { product_line: "updates" } }] },
      subscriptionsRetrieve: { id: "sub_u", status: "active", metadata: { product_line: "updates" } },
      ...invoicesListHooks(inv),
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_up", latest_charge: { amount_refunded: 2900, refunded: false } }),
    });
    const v = await new StripeSessionEntitlements(new FakeStripe("k")).check({
      subject: { type: "checkout_session", id: "cs_d" },
      asset: { kind: "base", edition: "mac" },
    });
    assert.strictEqual(v.updates.state, "none");
  });
});

describe("entitlement follow-ups (post-#30)", () => {
  test("latest paid without Updates price line falls back to older uncovered period", async () => {
    setUpdatesEnv();
    const olderEnd = "2026-08-01T00:00:00.000Z";
    const older = paidUpdatesInvoice(olderEnd, { id: "in_old", created: 100, lineId: "il_old" });
    const latestDigitalOnly = {
      id: "in_new", status: "paid", created: 300,
      lines: {
        data: [{
          id: "il_base", amount: 6900,
          pricing: { price_details: { price: "price_mac" } },
          period: { end: 9e9 },
        }],
      },
    };
    const sub = { id: "sub_1", status: "active", created: 1, metadata: { product_line: "updates" } };
    const { FakeStripe } = fakeStripeCtor({
      subscriptionsRetrieve: sub,
      subscriptionsList: { data: [sub] },
      ...invoicesListHooks([older]),
      invoicesList: (params) => {
        if (params.status === "paid") return { data: [latestDigitalOnly, older] };
        return { data: [latestDigitalOnly, older] };
      },
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_up", latest_charge: { amount_refunded: 0 } }),
    });
    const r = await resolveUpdatesState(new FakeStripe("k"), { customer: "cus_1", mode: "payment" });
    assert.strictEqual(r.state, "lapsed");
    assert.strictEqual(r.paidThrough, olderEnd);
  });

  test("single-line invoice uses max(credit notes, refunds) not both", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_partial", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_up",
          amount: 3900,
          discount_amounts: [{ amount: 1000 }],
          pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 1000 } }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: { data: [{ invoice_line_item: "il_up", amount: 1000 }] },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    const covered = await isUpdatesLineCovered(stripe, inv, "price_updates");
    assert.strictEqual(covered, false);
    const credited = await creditedCentsOnUpdatesInvoice(stripe, inv, "price_updates");
    assert.strictEqual(credited, 1000);
  });

  test("void credit notes do not count toward coverage", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_cn", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_up", amount: 3900, pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 0 } }),
      creditNotesList: () => ({
        data: [{
          status: "void",
          lines: { data: [{ invoice_line_item: "il_up", amount: 3900 }] },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), false);
  });

  test("coverage sums every Updates price line on the invoice", async () => {
    setUpdatesEnv();
    const end = Math.floor(Date.parse("2027-05-01T00:00:00Z") / 1000);
    const inv = {
      id: "in_multi", status: "paid", created: 1,
      lines: {
        data: [
          { id: "il_a", amount: 1500, pricing: { price_details: { price: "price_updates" } }, period: { end } },
          { id: "il_b", amount: 1500, pricing: { price_details: { price: "price_updates" } }, period: { end: end + 1 } },
        ],
      },
    };
    assert.strictEqual(updatesLinesOnInvoice(inv, "price_updates").length, 2);
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 0 } }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: { data: [{ invoice_line_item: "il_a", amount: 1500 }] },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), false);
    assert.strictEqual(
      await updatesLinePeriodEndIso(stripe, inv, "price_updates"),
      new Date((end + 1) * 1000).toISOString(),
    );
  });
});

describe("entitlement follow-ups round 1 (#31)", () => {
  test("paidThrough maxes period.end only on lines with per-line credit headroom", async () => {
    setUpdatesEnv();
    const endUncredited = Math.floor(Date.parse("2027-01-01T00:00:00Z") / 1000);
    const endCredited = Math.floor(Date.parse("2028-01-01T00:00:00Z") / 1000);
    const inv = {
      id: "in_mix", status: "paid", created: 1,
      lines: {
        data: [
          { id: "il_unc", amount: 3900, pricing: { price_details: { price: "price_updates" } }, period: { end: endUncredited } },
          { id: "il_cred", amount: 3900, pricing: { price_details: { price: "price_updates" } }, period: { end: endCredited } },
        ],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 0 } }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: { data: [{ invoice_line_item: "il_cred", amount: 3900 }] },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    const iso = await updatesLinePeriodEndIso(stripe, inv, "price_updates");
    assert.strictEqual(iso, new Date(endUncredited * 1000).toISOString());
  });

  test("all Updates lines fully credited on invoice yields no period end (none branch)", async () => {
    setUpdatesEnv();
    const endLate = Math.floor(Date.parse("2028-06-01T00:00:00Z") / 1000);
    const inv = {
      id: "in_all_cred", status: "paid", created: 1,
      lines: {
        data: [
          { id: "il_a", amount: 2000, pricing: { price_details: { price: "price_updates" } }, period: { end: endLate } },
          { id: "il_b", amount: 1000, pricing: { price_details: { price: "price_updates" } }, period: { end: endLate + 1 } },
        ],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: {
            data: [
              { invoice_line_item: "il_a", amount: 2000 },
              { invoice_line_item: "il_b", amount: 1000 },
            ],
          },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await updatesLinePeriodEndIso(stripe, inv, "price_updates"), null);
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), true);
    const sub = { id: "sub_c", status: "canceled", metadata: { product_line: "updates" } };
    const { FakeStripe: RS } = fakeStripeCtor({
      subscriptionsRetrieve: sub,
      subscriptionsList: { data: [sub] },
      invoicesList: () => ({ data: [inv] }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: {
            data: [
              { invoice_line_item: "il_a", amount: 2000 },
              { invoice_line_item: "il_b", amount: 1000 },
            ],
          },
        }],
      }),
    });
    const r = await resolveUpdatesState(new RS("k"), { customer: "cus", mode: "payment" });
    assert.strictEqual(r.state, "none");
  });

  test("gross 3362 credit note with discount and 2500 refund does not clear net 2900", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_gross", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_up", amount: 3900, discount_amounts: [{ amount: 1000 }],
          pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 2500 } }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: {
            data: [{
              invoice_line_item: "il_up",
              amount: 3362,
              discount_amounts: [{ amount: 862 }],
            }],
          },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await creditedCentsOnUpdatesInvoice(stripe, inv, "price_updates"), 2500);
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), false);
  });

  test("two Updates-only lines include amount_refunded in max coverage", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_prorate", status: "paid", created: 1,
      lines: {
        data: [
          { id: "il_a", amount: 1450, pricing: { price_details: { price: "price_updates" } }, period: { end: 1e9 } },
          { id: "il_b", amount: 1450, pricing: { price_details: { price: "price_updates" } }, period: { end: 1e9 + 1 } },
        ],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 2900 } }),
      creditNotesList: () => ({ data: [] }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), true);
  });

  test("mixed-price invoice ignores charge refund so digital refund cannot clear Updates", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_mixed", status: "paid", created: 1,
      lines: {
        data: [
          { id: "il_base", amount: 6900, pricing: { price_details: { price: "price_mac" } }, period: { end: 9e9 } },
          { id: "il_up", amount: 2900, pricing: { price_details: { price: "price_updates" } }, period: { end: 2e9 } },
        ],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 6900 } }),
      creditNotesList: () => ({ data: [] }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), false);
  });

  test("credit note and refund differ; larger value wins", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_diff", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_up", amount: 3900, discount_amounts: [{ amount: 1000 }],
          pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 1800 } }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: { data: [{ invoice_line_item: "il_up", amount: 1200 }] },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await creditedCentsOnUpdatesInvoice(stripe, inv, "price_updates"), 1800);
  });

  test("second line credit can cover summed invoice net", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_two", status: "paid", created: 1,
      lines: {
        data: [
          { id: "il_a", amount: 1500, pricing: { price_details: { price: "price_updates" } }, period: { end: 1e9 } },
          { id: "il_b", amount: 1400, pricing: { price_details: { price: "price_updates" } }, period: { end: 1e9 } },
        ],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_1", latest_charge: { amount_refunded: 0 } }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: { data: [{ invoice_line_item: "il_b", amount: 1400 }] },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), false);
    assert.strictEqual(await creditedCentsOnUpdatesInvoice(stripe, inv, "price_updates"), 1400);
  });

  test("line amount 0 counts as zero net not missing", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_zero", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_up", amount: 0, pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const { FakeStripe } = fakeStripeCtor({ creditNotesList: () => ({ data: [] }) });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), true);
  });

  test("credit note list paginates when has_more is true", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_page", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_up", amount: 3900, pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const calls = [];
    const { FakeStripe } = fakeStripeCtor({
      creditNotesList: (params) => {
        calls.push(params.starting_after);
        if (!params.starting_after) {
          return {
            data: [{ id: "cn_1", status: "issued", lines: { data: [{ invoice_line_item: "il_up", amount: 1000 }] } }],
            has_more: true,
          };
        }
        return {
          data: [{ id: "cn_2", status: "issued", lines: { data: [{ invoice_line_item: "il_up", amount: 2000 }] } }],
          has_more: false,
        };
      },
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await creditedCentsOnUpdatesInvoice(stripe, inv, "price_updates"), 3000);
    assert.deepStrictEqual(calls, [undefined, "cn_1"]);
  });
});

describe("entitlement follow-ups round 2 (#31)", () => {
  test("listAllCreditNotes stops on stuck has_more cursor", async () => {
    setUpdatesEnv();
    let pages = 0;
    const { FakeStripe } = fakeStripeCtor({
      creditNotesList: () => {
        pages += 1;
        return {
          data: [{ id: "cn_stuck", status: "issued", lines: { data: [] } }],
          has_more: true,
        };
      },
    });
    const notes = await listAllCreditNotes(new FakeStripe("k"), "in_stuck");
    assert.strictEqual(notes.length, 2);
    assert.strictEqual(pages, 2);
  });

  test("CN line net clamps at zero; 100 gross and 400 discount still allows 2900 cover", async () => {
    setUpdatesEnv();
    assert.strictEqual(creditNoteLineNetCents({ amount: 100, discount_amounts: [{ amount: 400 }] }), 0);
    const inv = {
      id: "in_clamp", status: "paid",
      lines: {
        data: [{
          id: "il_up", amount: 3900, discount_amounts: [{ amount: 1000 }],
          pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const { FakeStripe, calls } = fakeStripeCtor({
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: {
            data: [
              { invoice_line_item: { id: "il_up" }, amount: 100, discount_amounts: [{ amount: 400 }] },
              { invoice_line_item: "il_up", amount: 2900 },
            ],
          },
        }],
      }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), true);
    assert.strictEqual(calls.list.creditNotes.length, 1);
    assert.strictEqual(calls.list.invoicePayments.length, 0);
  });

  test("invoice.lines.has_more prevents treating invoice as Updates-only for refunds", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_paged", status: "paid",
      lines: {
        has_more: true,
        data: [{ id: "il_up", amount: 2900, pricing: { price_details: { price: "price_updates" } }, period: { end: 2e9 } }],
      },
    };
    assert.strictEqual(entireInvoiceIsUpdatesPrice(inv, "price_updates"), false);
    const { FakeStripe, calls } = fakeStripeCtor({
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_1" } }] },
      paymentIntentsRetrieve: () => { throw new Error("PI should not run"); },
      creditNotesList: () => ({ data: [] }),
    });
    const stripe = new FakeStripe("k");
    assert.strictEqual(await isUpdatesLineCovered(stripe, inv, "price_updates"), false);
    assert.strictEqual(calls.list.invoicePayments.length, 0);
  });

  test("resolveUpdatesState active when latest paid Updates line is uncovered", async () => {
    setUpdatesEnv();
    const paidInv = paidUpdatesInvoice("2029-01-01T00:00:00.000Z", { created: 200 });
    const sub = { id: "sub_act", status: "active", created: 1, metadata: { product_line: "updates" } };
    const { FakeStripe } = fakeStripeCtor({
      subscriptionsRetrieve: sub,
      subscriptionsList: { data: [sub] },
      ...invoicesListHooks(paidInv),
      invoicePaymentsList: { data: [{ payment: { payment_intent: "pi_up" } }] },
      paymentIntentsRetrieve: () => ({ id: "pi_up", latest_charge: { amount_refunded: 0 } }),
    });
    const r = await resolveUpdatesState(new FakeStripe("k"), { customer: "cus_1", mode: "payment" });
    assert.strictEqual(r.state, "active");
    assert.strictEqual(r.subscriptionId, "sub_act");
  });

  test("fully credited invoice yields none from canceled subscription", async () => {
    setUpdatesEnv();
    const inv = {
      id: "in_none", status: "paid", created: 1,
      lines: {
        data: [{
          id: "il_up", amount: 2900, pricing: { price_details: { price: "price_updates" } },
          period: { end: 2e9 },
        }],
      },
    };
    const { FakeStripe } = fakeStripeCtor({
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: { data: [{ invoice_line_item: "il_up", amount: 2900 }] },
        }],
      }),
    });
    const sub = { id: "sub_c", status: "canceled", metadata: { product_line: "updates" } };
    const hooks = fakeStripeCtor({
      subscriptionsRetrieve: sub,
      subscriptionsList: { data: [sub] },
      invoicesList: () => ({ data: [inv] }),
      creditNotesList: () => ({
        data: [{
          status: "issued",
          lines: { data: [{ invoice_line_item: "il_up", amount: 2900 }] },
        }],
      }),
    });
    const r = await resolveUpdatesState(new hooks.FakeStripe("k"), { customer: "cus", mode: "payment" });
    assert.strictEqual(r.state, "none");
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