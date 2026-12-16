#!/usr/bin/env node
/**
 * DoBi Updates (B-21) slice 1b — Stripe TEST-mode sandbox spike.
 * Zero npm dependencies. Run with STRIPE_API_KEY=sk_test_… or rk_test_… only.
 *
 * Subcommands: setup | api | sessions | verify <cs_id> | cleanup
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(import.meta.url);
const CLOCK_NAME_PREFIX = "spike-b21-";
const FORM_RETURN_URL = "https://example.invalid/r?session_id={CHECKOUT_SESSION_ID}";

const API_VERSION = "2026-03-25.dahlia";
const STRIPE_BASE = "https://api.stripe.com/v1";
const RESULTS_PATH = "./updates-sandbox-results.json";
const SPIKE = "b21";

const UPDATES_PRODUCT_NAME = "DoBi Updates";
const UPDATES_LOOKUP_KEY = "dobi_updates_yearly_v1";
const COUPON_ID = "UPDATES_FIRST_YEAR_10";
const DIGITAL_SPIKE_LOOKUP = "dobi_spike_digital_69";
const SSD_SPIKE_LOOKUP = "dobi_spike_ssd_199";
const TXCD_NONTAXABLE = "txcd_00000000";
const TXCD_DOWNLOADABLE = "txcd_10202003";
const TXCD_SSD_PRODUCT = "txcd_34040003";
const TXCD_SHIPPING = "txcd_92010001";

const EVENT_TYPES_V9 = [
  "invoice_payment.paid",
  "invoice.paid",
  "invoice.payment_failed",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "charge.dispute.closed",
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "charge.refunded",
  "charge.dispute.created",
];

/** @returns {{ ok: true } | { ok: false, reason: string }} */
export function validateStripeApiKey(key = process.env.STRIPE_API_KEY) {
  if (key == null || key === "") return { ok: false, reason: "missing" };
  if (key.startsWith("sk_test_") || key.startsWith("rk_test_")) return { ok: true };
  return { ok: false, reason: "invalid_prefix" };
}

function refuseUnlessTestKey() {
  const r = validateStripeApiKey();
  if (!r.ok) {
    console.error("test-mode key required");
    process.exit(1);
  }
}

function assertNotLivemode(body, context) {
  if (body && body.livemode === true) {
    console.error(`refusing livemode response (${context})`);
    process.exit(1);
  }
}

function flattenForm(obj, prefix = "", out = []) {
  if (obj === undefined || obj === null) return out;
  if (typeof obj !== "object") {
    out.push([prefix, String(obj)]);
    return out;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      flattenForm(obj[i], `${prefix}[${i}]`, out);
    }
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    const p = prefix ? `${prefix}[${k}]` : k;
    flattenForm(v, p, out);
  }
  return out;
}

function toFormBody(params) {
  const pairs = flattenForm(params);
  return new URLSearchParams(pairs).toString();
}

let _apiCallCount = 0;

async function stripeRequest(method, path, params = null, { idempotencyKey } = {}) {
  _apiCallCount += 1;
  const url = path.startsWith("http") ? path : `${STRIPE_BASE}${path.startsWith("/") ? "" : "/"}${path}`;
  const headers = {
    Authorization: `Bearer ${process.env.STRIPE_API_KEY}`,
    "Stripe-Version": API_VERSION,
  };
  let body;
  if (params && (method === "POST" || method === "PATCH" || method === "PUT")) {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    body = toFormBody(params);
  } else if (params && method === "GET") {
    const q = toFormBody(params);
    const join = url.includes("?") ? "&" : "?";
    const res = await fetch(`${url}${join}${q}`, { method: "GET", headers });
    return parseStripeResponse(res, `${method} ${path}`);
  }
  if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
  const res = await fetch(url, { method, headers, body });
  return parseStripeResponse(res, `${method} ${path}`);
}

async function parseStripeResponse(res, context) {
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Stripe ${context}: non-JSON response (${res.status})`);
  }
  assertNotLivemode(json, context);
  if (!res.ok) {
    const err = new Error(json.error?.message || `Stripe ${context} failed (${res.status})`);
    err.statusCode = res.status;
    err.stripe = json.error;
    throw err;
  }
  return json;
}

function loadResultsFile() {
  try {
    const raw = fs.readFileSync(RESULTS_PATH, "utf8");
    const data = JSON.parse(raw);
    if (data && Array.isArray(data.runs)) return data;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return { runs: [] };
}

function saveResultsFile(data) {
  fs.writeFileSync(RESULTS_PATH, `${JSON.stringify(data, null, 2)}\n`);
}

function startRun(subcommand) {
  return {
    subcommand,
    startedAt: new Date().toISOString(),
    endedAt: null,
    apiCalls: 0,
    objects: {},
    checks: {},
    tax: {},
    notes: [],
  };
}

function finishRun(store, run) {
  run.endedAt = new Date().toISOString();
  run.apiCalls = _apiCallCount;
  store.runs.push(run);
  saveResultsFile(store);
  printSummary(run);
}

function recordCheck(run, key, verdict, detail = {}) {
  run.checks[key] = {
    at: new Date().toISOString(),
    ...detail,
    status: verdict,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function linePriceId(line) {
  const price = line?.pricing?.price_details?.price;
  if (!price) return null;
  if (typeof price === "string") return price;
  if (typeof price === "object" && price.id) return price.id;
  return null;
}

function lineTaxCents(line) {
  return (line?.taxes || []).reduce((sum, t) => sum + (Number(t.amount) || 0), 0);
}

async function waitForTestClockReady(clockId, { attempts = 40, delayMs = 750 } = {}) {
  for (let i = 0; i < attempts; i += 1) {
    const clock = await stripeRequest("GET", `/test_helpers/test_clocks/${clockId}`);
    if (clock.status === "ready") return clock;
    await sleep(delayMs);
  }
  throw new Error(`test clock ${clockId} did not reach ready`);
}

async function searchSpikeSubscriptions({ retries = 6, delayMs = 2000 } = {}) {
  let last = null;
  for (let i = 0; i < retries; i += 1) {
    last = await stripeRequest("GET", "/subscriptions/search", {
      query: `metadata['spike']:'${SPIKE}'`,
      limit: 5,
    });
    const n = last.total_count ?? (last.data || []).length;
    if (n > 0) return { hit: true, result: last, attempts: i + 1 };
    if (i < retries - 1) await sleep(delayMs);
  }
  return { hit: false, result: last, attempts: retries };
}

function printSummary(run) {
  const ids = ["V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9", "V10", "V11", "V12", "V13", "V14"];
  console.log("\n--- spike summary ---");
  console.log(`${run.subcommand} @ ${run.startedAt}`);
  for (const id of ids) {
    const c = run.checks[id];
    const st = c ? c.status : "—";
    console.log(`${id}\t${st}`);
  }
  console.log("---------------------\n");
}

async function findPriceByLookupKey(lookupKey) {
  const listed = await stripeRequest("GET", "/prices", {
    lookup_keys: [lookupKey],
    limit: 1,
    active: true,
  });
  const row = listed.data && listed.data[0];
  return row || null;
}

async function findOrCreateUpdatesProduct(run) {
  const search = await stripeRequest("GET", "/products/search", {
    query: `active:'true' AND metadata['product_line']:'updates' AND metadata['spike']:'${SPIKE}'`,
    limit: 1,
  });
  let prod = search.data && search.data[0];
  if (!prod) {
    prod = await stripeRequest(
      "POST",
      "/products",
      {
        name: UPDATES_PRODUCT_NAME,
        tax_code: TXCD_NONTAXABLE,
        description: "Every new DoBi version while subscribed",
        metadata: { product_line: "updates", spike: SPIKE },
      },
      { idempotencyKey: `b21-product-updates-v1` },
    );
  }
  run.objects.updatesProductId = prod.id;
  return prod.id;
}

async function findOrCreateYearlyPrice(productId, run) {
  let price = await findPriceByLookupKey(UPDATES_LOOKUP_KEY);
  if (!price) {
    price = await stripeRequest(
      "POST",
      "/prices",
      {
        product: productId,
        unit_amount: 3900,
        currency: "usd",
        recurring: { interval: "year" },
        tax_behavior: "exclusive",
        lookup_key: UPDATES_LOOKUP_KEY,
        metadata: { product_line: "updates", spike: SPIKE },
      },
      { idempotencyKey: "b21-price-updates-yearly-v1" },
    );
  }
  run.objects.updatesPriceId = price.id;
  return price.id;
}

async function findOrCreateSpikeDigitalPrice(run) {
  let price = await findPriceByLookupKey(DIGITAL_SPIKE_LOOKUP);
  if (!price) {
    let productId = run.objects.spikeDigitalProductId;
    if (!productId) {
      const p = await stripeRequest(
        "POST",
        "/products",
        {
          name: "DoBi Digital (spike)",
          tax_code: TXCD_DOWNLOADABLE,
          metadata: { product_line: "digital", spike: SPIKE },
        },
        { idempotencyKey: "b21-product-digital-spike-v1" },
      );
      productId = p.id;
      run.objects.spikeDigitalProductId = productId;
    }
    price = await stripeRequest(
      "POST",
      "/prices",
      {
        product: productId,
        unit_amount: 6900,
        currency: "usd",
        tax_behavior: "exclusive",
        lookup_key: DIGITAL_SPIKE_LOOKUP,
        metadata: { spike: SPIKE },
      },
      { idempotencyKey: "b21-price-digital-spike-69" },
    );
  }
  run.objects.spikeDigitalPriceId = price.id;
  return price.id;
}

async function findOrCreateSpikeSsdPrice(run) {
  let price = await findPriceByLookupKey(SSD_SPIKE_LOOKUP);
  if (!price) {
    let productId = run.objects.spikeSsdProductId;
    if (!productId) {
      const p = await stripeRequest(
        "POST",
        "/products",
        {
          name: "DoBi SSD (spike)",
          tax_code: TXCD_SSD_PRODUCT,
          metadata: { product_line: "ssd", spike: SPIKE },
        },
        { idempotencyKey: "b21-product-ssd-spike-v1" },
      );
      productId = p.id;
      run.objects.spikeSsdProductId = productId;
    }
    price = await stripeRequest(
      "POST",
      "/prices",
      {
        product: productId,
        unit_amount: 19900,
        currency: "usd",
        tax_behavior: "exclusive",
        lookup_key: SSD_SPIKE_LOOKUP,
        metadata: { spike: SPIKE },
      },
      { idempotencyKey: "b21-price-ssd-spike-199" },
    );
  }
  run.objects.spikeSsdPriceId = price.id;
  return price.id;
}

async function findOrCreateCoupon(productId, run) {
  try {
    const existing = await stripeRequest("GET", `/coupons/${COUPON_ID}`);
    run.objects.couponId = existing.id;
    return existing.id;
  } catch (err) {
    if (err.statusCode !== 404) throw err;
  }
  const created = await stripeRequest(
    "POST",
    "/coupons",
    {
      id: COUPON_ID,
      amount_off: 1000,
      currency: "usd",
      duration: "once",
      name: "First year price",
      applies_to: { products: [productId] },
      metadata: { purpose: "updates_first_year", spike: SPIKE },
    },
    { idempotencyKey: "b21-coupon-updates-first-year" },
  );
  run.objects.couponId = created.id;
  return created.id;
}

async function findOrCreatePortalConfig(run) {
  const listed = await stripeRequest("GET", "/billing_portal/configurations", { limit: 100 });
  const hit = (listed.data || []).find(
    (c) => c.metadata && c.metadata.spike === SPIKE,
  );
  if (hit) {
    run.objects.portalConfigurationId = hit.id;
    return hit.id;
  }
  const created = await stripeRequest(
    "POST",
    "/billing_portal/configurations",
    {
      business_profile: { headline: "Manage DoBi Updates" },
      features: {
        subscription_cancel: { enabled: true, mode: "at_period_end" },
        payment_method_update: { enabled: true },
        invoice_history: { enabled: true },
        subscription_update: { enabled: false },
        customer_update: { enabled: false },
      },
      login_page: { enabled: true },
      metadata: { spike: SPIKE },
    },
    { idempotencyKey: "b21-portal-config-v1" },
  );
  run.objects.portalConfigurationId = created.id;
  return created.id;
}

async function ensureTaxSettings(run) {
  const settings = await stripeRequest("GET", "/tax/settings");
  run.tax.settingsStatus = settings.status;
  run.tax.defaults = {
    status: settings.status,
    head_office: settings.head_office || null,
  };
  if (settings.status !== "active") {
    run.notes.push(`Stripe Tax settings status=${settings.status}; confirm in Dashboard before live.`);
    recordCheck(run, "tax_settings", "INFO", { taxStatus: settings.status });
  }
  const regs = await stripeRequest("GET", "/tax/registrations", { limit: 100 });
  const mi = (regs.data || []).find(
    (r) => r.country === "US" && r.country_options?.us?.state === "MI",
  );
  if (!mi) {
    try {
      const created = await stripeRequest(
        "POST",
        "/tax/registrations",
        {
          country: "US",
          country_options: { us: { state: "MI", type: "state_sales_tax" } },
          active_from: "now",
        },
        { idempotencyKey: "b21-tax-reg-mi-test" },
      );
      run.tax.miRegistrationId = created.id;
      run.notes.push("Created test-mode MI tax registration for spike.");
    } catch (err) {
      run.notes.push(`MI tax registration not created: ${err.message}`);
      recordCheck(run, "tax_mi_registration", "INFO", { error: err.message });
    }
  } else {
    run.tax.miRegistrationId = mi.id;
  }
}

async function setupCommand(run) {
  await ensureTaxSettings(run);
  const productId = await findOrCreateUpdatesProduct(run);
  await findOrCreateYearlyPrice(productId, run);
  await findOrCreateCoupon(productId, run);
  await findOrCreateSpikeDigitalPrice(run);
  await findOrCreateSpikeSsdPrice(run);
  await findOrCreatePortalConfig(run);
  recordCheck(run, "setup", "PASS", { message: "spike objects ready" });
}

function dummyShippingOptions() {
  return [{
    shipping_rate_data: {
      display_name: "Calculated from address",
      type: "fixed_amount",
      fixed_amount: { amount: 0, currency: "usd" },
      tax_behavior: "exclusive",
      tax_code: TXCD_SHIPPING,
    },
  }];
}

function combinedSessionBaseParams(updatesPriceId, digitalPriceId, couponId) {
  return {
    mode: "subscription",
    line_items: [
      { price: digitalPriceId, quantity: 1 },
      { price: updatesPriceId, quantity: 1 },
    ],
    discounts: [{ coupon: couponId }],
    automatic_tax: { enabled: true },
    billing_address_collection: "required",
    payment_method_types: ["card", "link"],
    metadata: {
      product_line: "digital",
      edition: "mac",
      bind_to: "machine",
      release: "1.5.1",
      release_line: "1.5",
      updates: "attach",
      spike: SPIKE,
    },
    subscription_data: {
      metadata: {
        product_line: "digital",
        edition: "mac",
        owner_kind: "combined",
        base_line: "1.5",
        spike: SPIKE,
      },
    },
  };
}

function formSubscriptionParams(base) {
  return {
    ...base,
    ui_mode: "form",
    return_url: FORM_RETURN_URL,
  };
}

async function tryCreateSession(label, params, run, vKey) {
  try {
    const session = await stripeRequest(
      "POST",
      "/checkout/sessions",
      params,
      { idempotencyKey: `b21-cs-probe-${vKey}-${label}-${Date.now()}` },
    );
    return { accepted: true, sessionId: session.id, error: null };
  } catch (err) {
    return {
      accepted: false,
      sessionId: null,
      error: err.message,
      stripeCode: err.stripe?.code,
      stripeParam: err.stripe?.param,
    };
  }
}

async function apiCheckoutProbes(run, ids) {
  const base = combinedSessionBaseParams(ids.updatesPriceId, ids.digitalPriceId, ids.couponId);

  // V2: customer_creation and payment_intent_data rejected in subscription mode
  const v2a = await tryCreateSession(
    "customer_creation",
    { ...formSubscriptionParams(base), customer_creation: "always" },
    run,
    "V2a",
  );
  const v2b = await tryCreateSession(
    "payment_intent_data",
    {
      ...formSubscriptionParams(base),
      payment_intent_data: { metadata: { spike: SPIKE } },
    },
    run,
    "V2b",
  );
  const v2Pass = !v2a.accepted && !v2b.accepted;
  recordCheck(run, "V2", v2Pass ? "PASS" : "FAIL", {
    customer_creation: v2a,
    payment_intent_data: v2b,
    expect: "both rejected",
  });

  // V4: one discount limit; discounts + allow_promotion_codes
  const v4two = await tryCreateSession(
    "two_discounts",
    {
      ...formSubscriptionParams(base),
      discounts: [{ coupon: ids.couponId }, { coupon: ids.couponId }],
    },
    run,
    "V4two",
  );
  const v4promo = await tryCreateSession(
    "discounts_and_promo",
    {
      ...formSubscriptionParams(base),
      allow_promotion_codes: true,
    },
    run,
    "V4promo",
  );
  const v4Pass = !v4two.accepted && !v4promo.accepted;
  recordCheck(run, "V4", v4Pass ? "PASS" : "FAIL", {
    two_discounts: v4two,
    discounts_plus_promo: v4promo,
    expect: "both rejected",
  });

  // V11: ui_mode form subscription
  const v11 = await tryCreateSession(
    "form_subscription",
    formSubscriptionParams(base),
    run,
    "V11",
  );
  recordCheck(run, "V11", v11.accepted ? "PASS" : "FAIL", v11);

  // V12: SSD-style shipping in subscription mode
  const v12 = await tryCreateSession(
    "ssd_shipping_subscription",
    {
      mode: "subscription",
      ui_mode: "form",
      line_items: [
        { price: ids.ssdPriceId, quantity: 1 },
        { price: ids.updatesPriceId, quantity: 1 },
      ],
      discounts: [{ coupon: ids.couponId }],
      automatic_tax: { enabled: true },
      billing_address_collection: "required",
      shipping_address_collection: { allowed_countries: ["US"] },
      shipping_options: dummyShippingOptions(),
      payment_method_types: ["card", "link"],
      metadata: { product_line: "ssd", platform: "mac", spike: SPIKE },
      subscription_data: {
        metadata: { product_line: "ssd", owner_kind: "combined", spike: SPIKE },
      },
      return_url: FORM_RETURN_URL,
    },
    run,
    "V12",
  );
  recordCheck(run, "V12", v12.accepted ? "PASS" : "FAIL", v12);
}

function lineTaxSummary(invoice) {
  const lines = (invoice.lines && invoice.lines.data) || [];
  return lines.map((ln) => ({
    id: ln.id,
    description: ln.description,
    amount: ln.amount,
    taxes: ln.taxes,
    priceId: linePriceId(ln),
  }));
}

async function attachTestCard(customerId) {
  const pm = await stripeRequest("POST", "/payment_methods/pm_card_visa/attach", {
    customer: customerId,
  });
  await stripeRequest("POST", `/customers/${customerId}`, {
    invoice_settings: { default_payment_method: pm.id },
  });
  return pm.id;
}

async function apiInvoiceEmulation(run, ids) {
  const frozen = Math.floor(Date.now() / 1000);
  const clock = await stripeRequest(
    "POST",
    "/test_helpers/test_clocks",
    { frozen_time: frozen, name: `${CLOCK_NAME_PREFIX}emulation-${frozen}` },
    { idempotencyKey: `b21-clock-emul-${frozen}` },
  );
  run.objects.testClockId = clock.id;

  const customer = await stripeRequest(
    "POST",
    "/customers",
    {
      email: `updates-mi-b21-${frozen}@example.com`,
      test_clock: clock.id,
      address: {
        line1: "1 Woodward Ave",
        city: "Detroit",
        state: "MI",
        postal_code: "48201",
        country: "US",
      },
      metadata: { spike: SPIKE },
    },
    { idempotencyKey: `b21-cust-emul-${frozen}` },
  );
  run.objects.emulationCustomerId = customer.id;
  await attachTestCard(customer.id);

  const sub = await stripeRequest(
    "POST",
    "/subscriptions",
    {
      customer: customer.id,
      items: [{ price: ids.updatesPriceId }],
      add_invoice_items: [{ price: ids.digitalPriceId }],
      discounts: [{ coupon: ids.couponId }],
      automatic_tax: { enabled: true },
      metadata: { spike: SPIKE, product_line: "digital", owner_kind: "combined" },
    },
    { idempotencyKey: `b21-sub-emul-${frozen}` },
  );
  run.objects.emulationSubscriptionId = sub.id;

  const firstInvId = sub.latest_invoice;
  const firstInv = typeof firstInvId === "string"
    ? await stripeRequest("GET", `/invoices/${firstInvId}`, { expand: ["lines.data"] })
  : firstInvId;

  const firstPaid = firstInv.status === "paid" || firstInv.paid === true;
  recordCheck(run, "V1", firstPaid ? "PASS" : "FAIL", {
    invoiceId: firstInv.id,
    invoiceStatus: firstInv.status,
    amount_due: firstInv.amount_due,
    lines: lineTaxSummary(firstInv),
  });

  const firstLines = firstInv.lines?.data || [];
  const digitalLine = firstLines.find(
    (l) => l.amount === 6900 || linePriceId(l) === ids.digitalPriceId,
  );
  const updatesLine = firstLines.find((l) => linePriceId(l) === ids.updatesPriceId);
  const couponOnUpdatesOnly = updatesLine && Number(updatesLine.amount) === 2900
    && digitalLine && Number(digitalLine.amount) === 6900;
  recordCheck(run, "V3", couponOnUpdatesOnly ? "PASS" : "FAIL", {
    digitalLineAmount: digitalLine?.amount,
    updatesLineAmount: updatesLine?.amount,
    phase: "first_invoice",
  });

  const taxOnDigital = lineTaxCents(digitalLine);
  const taxOnUpdates = lineTaxCents(updatesLine);
  recordCheck(run, "V5", taxOnDigital > 0 && taxOnUpdates === 0 ? "PASS" : "FAIL", {
    taxOnDigital,
    taxOnUpdates,
    phase: "first_invoice",
  });

  await stripeRequest("POST", `/test_helpers/test_clocks/${clock.id}/advance`, {
    frozen_time: frozen + 366 * 86400,
  });
  await waitForTestClockReady(clock.id);

  const invList = await stripeRequest("GET", "/invoices", {
    customer: customer.id,
    limit: 5,
  });
  const renewal = (invList.data || []).find((inv) => inv.billing_reason === "subscription_cycle")
    || (invList.data || [])[0];
  const renewalAmount = renewal ? renewal.amount_due : null;
  const renewalOk = renewalAmount === 3900;
  recordCheck(run, "V3", renewalOk && run.checks.V3?.status === "PASS" ? "PASS" : run.checks.V3?.status || "FAIL", {
    ...(run.checks.V3 || {}),
    renewalInvoiceId: renewal?.id,
    renewalAmountDue: renewalAmount,
    expectRenewal: 3900,
  });

  if (renewal) {
    const rLines = renewal.lines?.data || [];
    const rDigital = rLines.find((l) => linePriceId(l) === ids.digitalPriceId);
    const rUpdates = rLines.find((l) => linePriceId(l) === ids.updatesPriceId);
    const rTaxDigital = lineTaxCents(rDigital);
    const rTaxUpdates = lineTaxCents(rUpdates);
    recordCheck(run, "V5", rTaxUpdates === 0 ? run.checks.V5?.status || "INFO" : "FAIL", {
      ...(run.checks.V5 || {}),
      renewalTaxOnUpdates: rTaxUpdates,
      renewalTaxOnDigital: rTaxDigital,
    });
  }

  const renewalInv = renewal
    ? await stripeRequest("GET", `/invoices/${renewal.id}`, { expand: ["lines.data"] })
    : null;
  const renewalTaxTotal = renewalInv
    ? (renewalInv.total_tax_amounts || []).reduce((s, t) => s + (t.amount || 0), 0)
    : null;
  recordCheck(run, "V6", "INFO", {
    renewalTaxTotal,
    renewalAmountDue: renewalInv?.amount_due,
    note: "fee vs $0 tax on renewal recorded for operator",
  });

  let autoTaxOff = null;
  try {
    const updated = await stripeRequest("POST", `/subscriptions/${sub.id}`, {
      automatic_tax: { enabled: false },
    });
    autoTaxOff = { ok: true, automatic_tax: updated.automatic_tax };
  } catch (err) {
    autoTaxOff = { ok: false, error: err.message };
  }
  recordCheck(run, "V6", run.checks.V6?.status || "INFO", {
    ...(run.checks.V6 || {}),
    automatic_tax_disabled: autoTaxOff,
  });

  // V7: invoice → invoice_payments → payment_intent → latest_charge
  let v7Calls = 0;
  const invForV7 = firstInv;
  v7Calls += 1;
  const invPayList = await stripeRequest("GET", "/invoice_payments", { invoice: invForV7.id, limit: 5 });
  v7Calls += 1;
  const invPay = (invPayList.data || [])[0];
  let pi = null;
  let charge = null;
  if (invPay && invPay.payment && invPay.payment.payment_intent) {
    const piId = typeof invPay.payment.payment_intent === "string"
      ? invPay.payment.payment_intent
      : invPay.payment.payment_intent.id;
    v7Calls += 1;
    pi = await stripeRequest("GET", `/payment_intents/${piId}`);
    if (pi.latest_charge) {
      const chId = typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge.id;
      v7Calls += 1;
      charge = await stripeRequest("GET", `/charges/${chId}`);
    }
  }
  recordCheck(run, "V7", invPay && pi && charge ? "PASS" : "FAIL", {
    apiCalls: v7Calls,
    invoiceId: invForV7.id,
    paymentIntentId: pi?.id,
    chargeId: charge?.id,
  });
  run.objects.emulationPaymentIntentId = pi?.id;
  run.objects.emulationChargeId = charge?.id;

  // V8: charge.payment_intent; partial refund of digital portion
  const piOnCharge = charge?.payment_intent;
  const v8PiOk = piOnCharge != null;
  let refund = null;
  let refundEvent = null;
  if (pi?.id) {
    try {
      refund = await stripeRequest("POST", "/refunds", {
        payment_intent: pi.id,
        amount: 6900,
        metadata: { spike: SPIKE, reason: "b21_partial_digital" },
      });
    } catch (err) {
      refund = { error: err.message };
    }
    const evList = await stripeRequest("GET", "/events", {
      type: "charge.refunded",
      limit: 5,
    });
    refundEvent = (evList.data || []).find((e) => e.data?.object?.payment_intent === pi.id)
      || (evList.data || [])[0];
  }
  recordCheck(run, "V8", v8PiOk ? "PASS" : "FAIL", {
    chargePaymentIntent: piOnCharge,
    refund,
    chargeRefundedEvent: refundEvent
      ? {
        id: refundEvent.id,
        type: refundEvent.type,
        payment_intent: refundEvent.data?.object?.payment_intent,
        amount_refunded: refundEvent.data?.object?.amount_refunded,
      }
      : null,
  });

  // V9: events since run start
  const since = Math.floor(new Date(run.startedAt).getTime() / 1000);
  const seen = {};
  for (const type of EVENT_TYPES_V9) {
    const ev = await stripeRequest("GET", "/events", {
      type,
      created: { gte: since },
      limit: 3,
    });
    seen[type] = (ev.data || []).map((e) => ({
      id: e.id,
      created: e.created,
      objectId: e.data?.object?.id,
    }));
  }
  recordCheck(run, "V9", "INFO", { since, events: seen });

  // V10: period end locations
  const subFull = await stripeRequest("GET", `/subscriptions/${sub.id}`, {
    expand: ["items.data"],
  });
  const itemEnds = (subFull.items?.data || []).map((it) => ({
    price: it.price?.id,
    current_period_end: it.current_period_end,
  }));
  const invLineEnds = (firstInv.lines?.data || []).map((l) => ({
    line: l.id,
    period_end: l.period?.end,
    priceId: linePriceId(l),
  }));
  recordCheck(run, "V10", "INFO", {
    items_current_period_end: itemEnds,
    invoice_line_period_end: invLineEnds,
    top_level_current_period_end_note: "deprecated on this API version; use items.data[].current_period_end",
    top_level_current_period_end: subFull.current_period_end ?? null,
  });

  // V14: subscription search
  try {
    const { hit, result: found, attempts } = await searchSpikeSubscriptions();
    const idsFound = (found.data || []).map((s) => s.id);
    recordCheck(run, "V14", hit ? "PASS" : "NOT VERIFIED", {
      total_count: found.total_count,
      ids: idsFound,
      searchAttempts: attempts,
      note: hit ? null : "empty search after retries (index lag or metadata not indexed)",
    });
  } catch (err) {
    recordCheck(run, "V14", "FAIL", { error: err.message, stripe: err.stripe });
  }

  // V13 manual
  recordCheck(run, "V13", "MANUAL", {
    check: "Dashboard → Settings → Billing → Subscriptions → Upcoming renewal emails (day options)",
  });
}

async function apiCommand(run) {
  const productId = await findOrCreateUpdatesProduct(run);
  const updatesPriceId = await findOrCreateYearlyPrice(productId, run);
  const couponId = await findOrCreateCoupon(productId, run);
  const digitalPriceId = await findOrCreateSpikeDigitalPrice(run);
  const ssdPriceId = await findOrCreateSpikeSsdPrice(run);
  const ids = { updatesPriceId, digitalPriceId, ssdPriceId, couponId };
  await apiCheckoutProbes(run, ids);
  await apiInvoiceEmulation(run, ids);
}

async function sessionsCommand(run) {
  const productId = await findOrCreateUpdatesProduct(run);
  const updatesPriceId = await findOrCreateYearlyPrice(productId, run);
  const couponId = await findOrCreateCoupon(productId, run);
  const digitalPriceId = await findOrCreateSpikeDigitalPrice(run);
  const params = {
    ...combinedSessionBaseParams(updatesPriceId, digitalPriceId, couponId),
    ui_mode: "hosted_page",
    success_url: "https://example.invalid/ok?session_id={CHECKOUT_SESSION_ID}",
  };
  const session = await stripeRequest(
    "POST",
    "/checkout/sessions",
    params,
    { idempotencyKey: `b21-hosted-combined-${Date.now()}` },
  );
  run.objects.hostedCheckoutSessionId = session.id;
  recordCheck(run, "sessions", "INFO", { sessionId: session.id });
  console.log(session.id);
  console.log(session.url);
}

async function verifyCommand(run, csId) {
  const session = await stripeRequest("GET", `/checkout/sessions/${csId}`, {
    expand: ["line_items", "subscription", "invoice"],
  });
  const invoiceId = session.invoice;
  let invoice = null;
  if (invoiceId) {
    invoice = await stripeRequest("GET", `/invoices/${typeof invoiceId === "string" ? invoiceId : invoiceId.id}`, {
      expand: ["lines.data"],
    });
  }
  let subscription = session.subscription;
  if (subscription && typeof subscription === "string") {
    subscription = await stripeRequest("GET", `/subscriptions/${subscription}`);
  }
  const lines = invoice ? lineTaxSummary(invoice) : [];
  const v1ok = session.payment_status === "paid" && lines.length >= 1;
  recordCheck(run, "V1", v1ok ? "PASS" : "FAIL", {
    payment_status: session.payment_status,
    invoiceId: invoice?.id,
    lines,
  });
  recordCheck(run, "V2", session.customer ? "PASS" : "FAIL", {
    customer: session.customer,
    payment_intent: session.payment_intent,
    expect: "customer set, payment_intent null",
  });
  const fullLines = invoice ? (invoice.lines?.data || []) : [];
  const digitalLineFull = fullLines.find((l) => l.amount === 6900);
  const updatesLineFull = fullLines.find((l) => l.amount === 2900 || l.amount === 3900);
  const taxDigital = lineTaxCents(digitalLineFull);
  const taxUpdates = lineTaxCents(updatesLineFull);
  recordCheck(run, "V5", taxDigital > 0 && taxUpdates === 0 ? "PASS" : "FAIL", { taxDigital, taxUpdates });
  let v7Calls = 0;
  if (invoice) {
    v7Calls += 1;
    const invPayList = await stripeRequest("GET", "/invoice_payments", { invoice: invoice.id, limit: 3 });
    v7Calls += 1;
    const invPay = (invPayList.data || [])[0];
    recordCheck(run, "V7", invPay ? "PASS" : "FAIL", {
      session_payment_intent: session.payment_intent,
      invoice_payment: invPay?.id,
      apiCalls: v7Calls,
    });
  }
  const metaCopied = subscription && subscription.metadata && subscription.metadata.spike === SPIKE;
  recordCheck(run, "verify_metadata", metaCopied ? "PASS" : "FAIL", {
    session_metadata: session.metadata,
    subscription_metadata: subscription?.metadata,
  });
  run.objects.verifiedSessionId = csId;
}

async function cleanupCommand(run) {
  let canceled = 0;
  try {
    const search = await stripeRequest("GET", "/subscriptions/search", {
      query: `metadata['spike']:'${SPIKE}'`,
      limit: 100,
    });
    for (const sub of search.data || []) {
      if (sub.status === "canceled") continue;
      try {
        await stripeRequest("DELETE", `/subscriptions/${sub.id}`);
        canceled += 1;
      } catch (err) {
        run.notes.push(`cancel ${sub.id}: ${err.message}`);
      }
    }
  } catch (err) {
    run.notes.push(`subscription search failed: ${err.message}`);
  }

  let clocksDeleted = 0;
  const clocks = await stripeRequest("GET", "/test_helpers/test_clocks", { limit: 100 });
  for (const clock of clocks.data || []) {
    if (!clock.name || !clock.name.startsWith(CLOCK_NAME_PREFIX)) continue;
    try {
      await stripeRequest("DELETE", `/test_helpers/test_clocks/${clock.id}`);
      clocksDeleted += 1;
    } catch (err) {
      run.notes.push(`clock delete ${clock.id}: ${err.message}`);
    }
  }
  recordCheck(run, "cleanup", "PASS", { subscriptionsCanceled: canceled, clocksDeleted });
}

async function main() {
  refuseUnlessTestKey();
  const [sub, ...rest] = process.argv.slice(2);
  if (!sub || sub === "--help" || sub === "-h") {
    console.log("Usage: updates-sandbox-spike.mjs <setup|api|sessions|verify <cs_id>|cleanup>");
    process.exit(sub ? 0 : 1);
  }

  const store = loadResultsFile();
  const run = startRun(sub);
  _apiCallCount = 0;

  try {
    if (sub === "setup") await setupCommand(run);
    else if (sub === "api") await apiCommand(run);
    else if (sub === "sessions") await sessionsCommand(run);
    else if (sub === "verify") {
      const csId = rest[0];
      if (!csId || !csId.startsWith("cs_")) {
        console.error("verify requires a Checkout Session id (cs_…)");
        process.exit(1);
      }
      await verifyCommand(run, csId);
    } else if (sub === "cleanup") await cleanupCommand(run);
    else {
      console.error(`unknown subcommand: ${sub}`);
      process.exit(1);
    }
  } catch (err) {
    recordCheck(run, "fatal", "FAIL", { error: err.message, stripe: err.stripe });
    console.error(err.message);
    finishRun(store, run);
    process.exit(1);
  }

  finishRun(store, run);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
const isMain = invokedPath === scriptPath;

if (isMain) {
  main();
} else if (invokedPath && path.basename(invokedPath) === "updates-sandbox-spike.mjs") {
  console.error(`invoke: node ${scriptPath} <setup|api|sessions|verify <cs_id>|cleanup>`);
  process.exit(1);
}