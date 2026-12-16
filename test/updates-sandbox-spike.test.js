/**
 * Unit tests for updates-sandbox-spike.mjs (no Stripe network).
 */
const { test, describe } = require("node:test");
const assert = require("node:assert");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const script = path.join(__dirname, "../scripts/spikes/updates-sandbox-spike.mjs");

describe("updates-sandbox-spike key guard", () => {
  test("validateStripeApiKey accepts sk_test_ and rk_test_", async () => {
    const { validateStripeApiKey } = await import("../scripts/spikes/updates-sandbox-spike.mjs");
    assert.strictEqual(validateStripeApiKey("sk_test_abc").ok, true);
    assert.strictEqual(validateStripeApiKey("rk_test_abc").ok, true);
  });

  test("validateStripeApiKey rejects missing, live, and bad prefixes", async () => {
    const { validateStripeApiKey } = await import("../scripts/spikes/updates-sandbox-spike.mjs");
    assert.strictEqual(validateStripeApiKey(undefined).ok, false);
    assert.strictEqual(validateStripeApiKey("").ok, false);
    assert.strictEqual(validateStripeApiKey("sk_live_abc").ok, false);
    assert.strictEqual(validateStripeApiKey("sk_abc").ok, false);
  });

  test("main exits 1 without test key before any network", () => {
    const r = spawnSync(process.execPath, [script, "setup"], {
      env: { ...process.env, STRIPE_API_KEY: "" },
      encoding: "utf8",
    });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /test-mode key required/);
  });

  test("main exits 1 for sk_live_ key", () => {
    const r = spawnSync(process.execPath, [script, "setup"], {
      env: { ...process.env, STRIPE_API_KEY: "sk_live_not_a_real_key" },
      encoding: "utf8",
    });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /test-mode key required/);
  });
});