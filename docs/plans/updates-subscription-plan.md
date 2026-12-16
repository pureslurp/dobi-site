# DoBi Updates (B-21): build plan

Planner output, Wed Dec 16, 2026. Plan only: no application code, no PR, nothing created in Stripe, R2, Vercel or PythonAnywhere (PA).

Read for this plan: `pureslurp/dobi-site` at `042da71` (main) and `pureslurp/DoBi` at `9002b8b` (tag `v1.5.1`, cloned read-only).

Markers: **[V]** Stripe behavior the sandbox spike must confirm. **[A]** assumption I could not settle from code. **[Fixed]** an assumption from the source plan that the code settled.

---

## 0. What the code says today (corrections to the source plan)

| # | Source plan said | Code says | Effect on the plan |
|---|---|---|---|
| 1 | PA server is in neither repo | `DoBi/server/app.py` and `DoBi/server/stripe_fulfill.py` are the PA code. `server/README.md`: "`server/app.py` is the same file that runs on PythonAnywhere". Deploy = upload both files. | PA changes below are written in prose as asked, but they map onto those two files, and the builder should land them as DoBi PRs with tests in `server/tests/` before Sean uploads them. |
| 2 | Session metadata `release` holds `1.4.2` [A] | **[Fixed]** `create-digital-session.js` `buildSessionParams()` stamps `release: RELEASE` on session and PI metadata. `RELEASE` was `"1.4.2"` from the digital launch (PR 21, Nov 30) until PR 26 (Dec 13, 19:52 ET), `"1.5.0"` for about 4 hours, and `"1.5.1"` since PR 27 (Dec 13, 23:41 ET). | Stripe already records the version current at purchase. No new storage is needed for `/download` to know a buyer's line. |
| 3 | `/download` presigns the edition's current object | **[Fixed]** `download.js` presigns `EDITIONS[edition].objectKey`, which `digital-config.js` builds from `RELEASE`. Every live link serves whatever `RELEASE` is. | **This already happened once:** since Dec 13, every Stripe buyer who bought 1.4.2 gets 1.5.1 from their link. See open question Q1. Bumping `RELEASE` to 1.6 today would give 1.6 to everyone. |
| 4 | Existing buyers are on 1.4 | Stripe buyers are on 1.4.2 (Nov 30 to Dec 13) or 1.5.x (after), but all of them can download 1.5.1 now. Gumroad buyers: 1.3.x or 1.4.x by date; `gumroad_sales` has no version column. SSD buyers: whatever Sean loaded; nothing records it. | Recommend a grandfather floor: every owner who bought before Updates launches has line **1.5**. Q1. |
| 5 | Vercel Stripe key may lack Subscriptions write [A] | **[Fixed]** both `create-digital-session.js` and `create-embedded-session.js` reject any key not starting with `sk_`, so production runs on a full secret key, which can write subscription metadata. | The upgrade log can live on the subscription's metadata, written by `/download`. A full key on Vercel is also a risk (§9). |
| 6 | SSD checkout has no `customer_creation`; PR 23 status [A] | **[Fixed]** PR 23 is merged (`f57779c`). `create-embedded-session.js` sets `customer_creation: "always"`, `automatic_tax`, `shipping_address_collection`, `ui_mode: "form"`, metadata `{platform}` only (no `product_line`). | Every SSD buyer has a Stripe customer, so the late add can reuse it. PA ignores SSD sessions today (`_fulfill` returns "not a digital order"). |
| 7 | Gumroad | dobi-site has no Gumroad references (`test/cutover.test.js` enforces "no page mentions Gumroad"). DoBi still has: the live `POST /gumroad-license` route and `gumroad_sales` table in `server/app.py`; `stripe_fulfill.email_content()` reuses the Gumroad email text and regex-replaces "from your Gumroad receipt"; a stale "Gumroad ships the zips" comment in `release/macos/release.sh`; Gumroad wording in `release/macos/README.md` and `sign_and_notarize.sh`. | Gumroad is legacy only: owner lookup reads `gumroad_sales` (`email`, `license_id`, `product` permalink, `bind_to`, `status`). Q9 asks whether the Gumroad listings are off and whether buyers can still pull files from their Gumroad library. |
| 8 | Email | dobi-site sends no email (only `api/lib/error-reporter.js` posting to FormSubmit). All customer email goes from PA through Resend (`app.py` `deliver_key_email()`, `_send_via_resend()`), Gmail SMTP fallback. | Every new email (Updates block, magic link, new-version notice, subscription ended) is sent by PA. |
| 9 | (not mentioned) | Vercel Hobby limit is 12 functions. Every `.js` under `api/` counts unless a path segment starts with `_` (commit `99efc72`). Today: 6 endpoints + 5 files in `api/lib/` = **11**. | Moving `api/lib/` to `api/_lib/` frees 5 slots. Must happen before adding endpoints. |
| 10 | CI is manual-only | DoBi: yes (`workflow_dispatch`). dobi-site: `.github/workflows/stripe-ci.yml` runs on every `pull_request` and on push to `main` (ubuntu, guarded to `sk_test_`). | Every dobi-site PR the builder opens triggers CI automatically. Q12. |
| 11 | (not mentioned) | `faq.html` "How do I get updates?": "Ongoing updates and improvements are included with your purchase at no extra cost. Major new versions of DoBi may be released separately in the future." `index.html`: "One-time purchase. No subscriptions, no recurring fees." `about.html`: "no subscription". | Existing buyers were told updates are included. That copy changes with slice 3, and Q1/Q2 decide what existing buyers get. |
| 12 | (not mentioned) | The download link token is `HMAC(v1|session|edition|expiry)` (`api/_digital/link-token.js`, `stripe_fulfill.link_token()`). No version in it. | Version is resolved server-side at click time. No link format change; every existing 30-day link follows the new rules the moment slice 1 deploys. |

---

## 1. Version pinning

### 1.1 Where the purchased line lives

- **Source of truth for `/download`: Stripe Checkout Session metadata**, because `/download` already retrieves the session and cannot read PA.
  - Digital `mode: payment` sessions: existing `release` (e.g. `1.5.1`). New sessions also get `release_line` (`1.5`) so Sean can read it in the dashboard.
  - Combined `mode: subscription` sessions: same keys on `metadata` and `subscription_data.metadata`.
  - Standalone Updates sessions (late add, Gumroad or SSD owners): `base_line` set by the server from the owner record.
- **Line rule:** `line = major.minor` of the version. `effective_base_line = max(line(release), GRANDFATHER_LINE)` for sessions created before `UPDATES_LAUNCHED_AT`; after that, `line(release)` as is. `GRANDFATHER_LINE = "1.5"` (Q1).
- **PA copy** (for mailers and support, not for access): new `stripe_sales` columns `release`, `release_line` (§8.3).
- **SSD hardware:** Sean records `release` at bind time on a new PA `ssd_sales` row (§8.3). Default `1.5` for past drives.

### 1.2 `releases.json` manifest

Recommendation: the canonical copy is **committed in dobi-site** at `api/_digital/releases.json` and bundled into the function; a mirror is uploaded to R2 at `dobi-downloads/releases.json` for release tooling and the upgrade tool. Reasons: it deploys atomically with the code that reads it, each release already needs a dobi-site PR today (PRs 26, 27 bumped `RELEASE`), and `/download` gains no extra R2 read or failure mode. If Sean prefers R2 as the source of truth, `/download` would presign and fetch it with a short in-memory cache; same schema (Q10).

```json
{
  "schema": 1,
  "current": "1.5.1",
  "releases": [
    {
      "version": "1.5.1",
      "line": "1.5",
      "released_at": "2026-12-14T04:41:42Z",
      "editions": {
        "mac":         { "r2_key": "v1.5.1/DoBi-darwin-v1.5.1.zip",               "sha256": "<from SHA256SUMS.txt>", "bytes": 0 },
        "mac-ssd":     { "r2_key": "v1.5.1/DoBi-darwin-portable-ssd-v1.5.1.zip",  "sha256": "...", "bytes": 0 },
        "windows":     { "r2_key": "v1.5.1/DoBi-windows-v1.5.1.zip",              "sha256": "...", "bytes": 0 },
        "windows-ssd": { "r2_key": "v1.5.1/DoBi-windows-portable-ssd-v1.5.1.zip", "sha256": "...", "bytes": 0 }
      },
      "upgrade_tool": { "mac": null, "windows": null }
    }
  ]
}
```

Rules enforced by a unit test: versions unique and semver; `line` matches `version`; `released_at` is when the site started serving it (deploy time), monotonic by version; every listed edition has `r2_key` and 64-hex `sha256`; `current` exists. `released_at` for existing entries: 1.4.2 = digital launch deploy (Nov 30/Dec 1), 1.5.0 = `2026-12-14T00:52:47Z`, 1.5.1 = `2026-12-14T04:41:42Z` (merge times of PRs 26/27; builder confirms against Vercel deploy times). Drop entries whose R2 objects are deleted; keep the latest patch of each line (source plan).

`digital-config.js`: `RELEASE` becomes `CURRENT_RELEASE = manifest.current` (stamped on new sessions); `EDITIONS[*].objectKey` is removed so nothing can serve "current" by accident.

### 1.3 `/download` resolution rules

New pure function `resolveVersion({ manifest, edition, baseLine, updates })` in a new `api/_digital/releases.js`. Inputs come from `entitlement.check()`:

- `baseLine`: §1.1.
- `updates`: `{ state: "none" | "active" | "lapsed", paidThrough }` (§7).

Definitions: `lineStart(L)` = `released_at` of the first release in line `L`. `latestPatch(L)` = highest version in line `L` that has this edition.

| Buyer | Entitled lines | Served |
|---|---|---|
| Non-subscriber (`none`) | `{baseLine}` | `latestPatch(baseLine)` |
| Active subscriber, including a brand new one | all lines | `latestPatch(highest line)` |
| Lapsed (canceled, unpaid, past_due) | `{baseLine} ∪ {L : lineStart(L) <= paidThrough}` | `latestPatch(highest entitled line)` |

So 1.X.Y patches are always free inside any entitled line, including lines a lapsed subscriber earned while paying (a 1.6 earned while subscribed keeps getting 1.6.Y). If no entitled line has this edition, deny with "unavailable" and log; never fall through to `current`.

`past_due` counts as lapsed (Smart Retries in progress): the buyer keeps what they paid for and gets the newest line again once the retry succeeds.

### 1.4 The fix that must land before any 1.6 object or `current` bump

Slice 1 ships `releases.json` + `resolveVersion()` + the `download.js` change, with no subscription logic (`updates.state` is always `none`). Behavior on deploy is unchanged for everyone (all owners resolve to 1.5.1 via the 1.5 floor). From then on, adding a 1.6 entry to the manifest or setting `current: "1.6.0"` changes what new buyers purchase and what subscribers get, but never what a 1.5 non-subscriber's link serves. Guard tests:

- Fixture manifest with a fake `1.6.0`: a session with `release: "1.4.2"` or `"1.5.1"` resolves to 1.5.1.
- Removing the 1.5 line from the fixture makes a 1.5 buyer's link deny, not serve 1.6.
- No code path in `download.js` reads `CURRENT_RELEASE`.

Uploading `v1.6.0/…zip` to the private bucket is harmless once this is live, since only `/download` presigns.

---

## 2. Stripe sandbox objects

All created by the builder in **test mode only** during the slice 1 spike, after Sean's OK. Live objects are created by Sean later, one by one, with the same parameters.

| Object | Spec |
|---|---|
| Product "DoBi Updates" | `tax_code: txcd_00000000` (Nontaxable), metadata `product_line=updates` |
| Price, yearly | `unit_amount: 3900`, `currency: usd`, `recurring.interval: year`, `tax_behavior: exclusive`, `lookup_key: dobi_updates_yearly_v1`. Env: `STRIPE_PRICE_UPDATES_YEARLY` |
| Coupon, first year | `id: UPDATES_FIRST_YEAR_10`, `amount_off: 1000`, `currency: usd`, `duration: once`, `applies_to.products: [Updates product]`, `name: "First year price"`. Env: `STRIPE_COUPON_UPDATES_FIRST_YEAR`. Never exposed as a promotion code. |
| Existing $69 / $199 prices | Unchanged, stay taxed (`STRIPE_PRICE_DIGITAL_*`, `STRIPE_PRICE_SSD_*`). |
| Customer Portal configuration | Cancel at period end, update payment method, invoice history; no plan switching, no customer detail updates; login page on (no-code login link for emails). |
| Webhook endpoint (test) | The existing PA test endpoint, with added event types (§4). |
| PA restricted key (test, later live) | §8.3. Sean creates it. |

**Metadata keys** (on session `metadata` and `subscription_data.metadata` unless noted):

| Key | Values | Set by |
|---|---|---|
| `product_line` | `digital` (base digital, existing), `updates` (standalone Updates), `ssd` (new, SSD sessions) | checkout endpoints |
| `edition` | `mac`, `mac-ssd`, `windows`, `windows-ssd` | checkout endpoints |
| `bind_to`, `release` | existing | `create-digital-session` |
| `release_line` | `1.5` | `create-digital-session` |
| `updates` | `attach` (combined), absent otherwise | `create-digital-session` |
| `owner_kind` | `stripe_digital`, `stripe_ssd`, `gumroad`, `combined` | Updates sessions |
| `owner_ref` | base `cs_…`, or Gumroad `dedupe_key` | Updates sessions |
| `owner_pi` | base `pi_…` if any | Updates sessions |
| `base_line` | `1.5` | Updates sessions |
| `price_kind` | `first_year_29`, `standard_39` | Updates sessions |
| `upgrade_downloaded` | `1.6.0@2027-03-01T12:00:00Z` (first only) | `/download`, subscription metadata only |
| `upgrade_last` | same format, latest | `/download`, subscription metadata only |
| `updates_void` | `refunded`, `base_refunded`, `dispute_lost` | PA, subscription metadata only |

### 2.1 $29 first year: options

| Option | How | Verdict |
|---|---|---|
| **A. Coupon `duration: once` on the $39 price** | Session `discounts: [{coupon}]`, `applies_to` Updates only | **Recommended.** First invoice $29, renewal $39 with no extra code. One price to report on. Customer sees "First year price −$10" in Checkout. |
| B. $29 price + subscription schedule to $39 | Webhook converts the new subscription into a schedule | Checkout can't create schedules; a missed webhook leaves the buyer at $29 forever. |
| C. $29/yr price, webhook swaps to $39 after first invoice | `subscriptions.update` with `proration_behavior: none` | Same failure mode as B, plus a write on every sale. |
| D. Free trial or negative line | n/a | Checkout rejects negative prices; a trial misstates the charge. |

Constraint **[V]**: a Checkout Session accepts one entry in `discounts`, and `discounts` can't be combined with `allow_promotion_codes`. So a friend-code session can't also carry the Updates coupon. Plan: when `?code=` resolves to a discount, the checkbox is hidden and the success page offers the 7-day $29 add instead (Q4).

### 2.2 The 7-day window

Eligible when the base session (digital or SSD) is `complete`, paid, not refunded or disputed, `now - session.created <= 7 * 86400`, and the customer has no Updates subscription in `active`, `trialing` or `past_due`. Offered from the success page (`order-success.html`, has `session_id`) and from the key email (PA adds a signed link, §6). After day 7 the same link opens the $39 flow.

### 2.3 Test-mode creation steps for the spike (do not run in this planning run)

Run by the builder with Sean's **test** key only. The script refuses anything else.

```bash
set -euo pipefail
case "${STRIPE_API_KEY:-}" in sk_test_*|rk_test_*) ;; *) echo "test-mode key required" >&2; exit 1;; esac
V=2026-03-25.dahlia

stripe post /v1/products --stripe-version "$V" \
  -d name="DoBi Updates" -d tax_code=txcd_00000000 \
  -d "description=Every new DoBi version while subscribed" \
  -d "metadata[product_line]=updates"
# -> prod_U

stripe post /v1/prices --stripe-version "$V" \
  -d product=prod_U -d unit_amount=3900 -d currency=usd \
  -d "recurring[interval]=year" -d tax_behavior=exclusive \
  -d lookup_key=dobi_updates_yearly_v1 -d "metadata[product_line]=updates"
# -> price_Y

stripe post /v1/coupons --stripe-version "$V" \
  -d id=UPDATES_FIRST_YEAR_10 -d amount_off=1000 -d currency=usd -d duration=once \
  -d "name=First year price" -d "applies_to[products][0]=prod_U" \
  -d "metadata[purpose]=updates_first_year"

stripe post /v1/billing_portal/configurations --stripe-version "$V" \
  -d "business_profile[headline]=Manage DoBi Updates" \
  -d "features[subscription_cancel][enabled]=true" \
  -d "features[subscription_cancel][mode]=at_period_end" \
  -d "features[payment_method_update][enabled]=true" \
  -d "features[invoice_history][enabled]=true" \
  -d "features[subscription_update][enabled]=false" \
  -d "features[customer_update][enabled]=false" \
  -d "login_page[enabled]=true"

# Combined digital session, the exact params create-digital-session would send.
stripe post /v1/checkout/sessions --stripe-version "$V" \
  -d mode=subscription -d ui_mode=hosted \
  -d "line_items[0][price]=$TEST_PRICE_DIGITAL_MAC" -d "line_items[0][quantity]=1" \
  -d "line_items[1][price]=price_Y" -d "line_items[1][quantity]=1" \
  -d "discounts[0][coupon]=UPDATES_FIRST_YEAR_10" \
  -d "automatic_tax[enabled]=true" -d billing_address_collection=required \
  -d "payment_method_types[0]=card" -d "payment_method_types[1]=link" \
  -d "metadata[product_line]=digital" -d "metadata[edition]=mac" \
  -d "metadata[bind_to]=machine" -d "metadata[release]=1.5.1" -d "metadata[release_line]=1.5" \
  -d "metadata[updates]=attach" \
  -d "subscription_data[metadata][product_line]=digital" \
  -d "subscription_data[metadata][edition]=mac" -d "subscription_data[metadata][owner_kind]=combined" \
  -d "subscription_data[metadata][base_line]=1.5" \
  -d "success_url=https://example.invalid/ok?session_id={CHECKOUT_SESSION_ID}"
# Complete at session.url with 4242 4242 4242 4242 and a Detroit, MI 48201 billing address.

# Test clock run for the $29 -> $39 renewal (Checkout with a clock-bound customer):
stripe post /v1/test_helpers/test_clocks -d frozen_time="$(date +%s)" -d name=updates-renewal   # -> clock_C
stripe post /v1/customers -d email=updates-mi@example.com -d test_clock=clock_C \
  -d "address[line1]=1 Woodward Ave" -d "address[city]=Detroit" -d "address[state]=MI" \
  -d "address[postal_code]=48201" -d "address[country]=US"                                     # -> cus_T
# Same session as above plus -d customer=cus_T -d "customer_update[address]=auto"; complete it, then:
stripe post /v1/test_helpers/test_clocks/clock_C/advance -d frozen_time="$(( $(date +%s) + 366*86400 ))"
stripe get /v1/invoices -d customer=cus_T -d limit=3   # expect renewal: amount_due 3900, tax 0
```

The spike also repeats the session with `ui_mode=form` from a dobi-site Preview deployment that has test keys (needs Sean's OK to use that Preview), and records every [V] result in `docs/spikes/updates-sandbox-results.md`.

**[V] list for the spike:**

1. `mode: subscription` with one one-time price and one recurring price puts both on the first invoice; `payment_status: paid` on `checkout.session.completed`.
2. `customer_creation` and `payment_intent_data` are rejected in subscription mode; a customer is always created.
3. Coupon with `applies_to` discounts only the Updates line; $69 untouched; renewal invoice $39.
4. One-entry limit on `discounts`; `discounts` + `allow_promotion_codes` rejected.
5. MI address: tax on $69 line, $0 on Updates line, both on the first invoice and on the renewal.
6. Whether the Stripe Tax fee is charged on a renewal with `automatic_tax` on and $0 tax; whether `subscriptions.update({automatic_tax:{enabled:false}})` after the first invoice is clean.
7. `session.payment_intent` is null; the payment is reachable via `session.invoice` → `invoice.payments` (or `GET /v1/invoice_payments?invoice=`) → `payment.payment_intent` → `latest_charge`. Expansion depth: does one retrieve work or are two calls needed.
8. `charge.payment_intent` is set on the invoice's charge and `charge.refunded` carries it.
9. Event names and payloads: `invoice_payment.paid`, `invoice.paid`, `customer.subscription.*`, `charge.dispute.closed`.
10. Subscription period end location in this API version (`items.data[].current_period_end`), and invoice line `period.end` for the Updates line.
11. `ui_mode: "form"` (`initCheckoutFormSdk`) supports subscription mode and shows "then $39/year".
12. SSD in subscription mode: §3.3.
13. Upcoming-renewal reminder email setting and its day options.
14. Subscription search by metadata works in test mode (only needed as a fallback).

---

## 3. Checkout changes

### 3.1 Digital (`checkout.html?edition=…` → `api/create-digital-session.js`)

- **Checkbox unchecked (default): today's `mode: payment` session, byte for byte.** Existing tests in `test/digital-checkout.test.js` keep passing unchanged.
- **Checked:** the page calls `destroyCheckout()` and `bootstrap()` again with `{edition, updates: true}`. The server builds:

```js
{
  mode: "subscription",
  ui_mode: "form",
  line_items: [{ price: digitalPriceId, quantity: 1 }, { price: UPDATES_PRICE, quantity: 1 }],
  discounts: [{ coupon: UPDATES_COUPON }],
  automatic_tax: { enabled: true },
  billing_address_collection: "required",
  payment_method_types: ["card", "link"],
  metadata: { edition, bind_to, product_line: "digital", release, release_line, updates: "attach" },
  subscription_data: { metadata: { edition, product_line: "digital", owner_kind: "combined", base_line } },
  return_url: `${origin}/order-success.html?session_id={CHECKOUT_SESSION_ID}&type=digital&updates=1`,
}
```

  No `customer_creation`, no `payment_intent_data`, no `allow_promotion_codes`. A `code` plus `updates: true` returns 400 (the page never sends both).
- Gated by `UPDATES_ENABLED=1` in Production, like `digitalCheckoutEnabled()`.
- Copy beside the checkbox (source plan §4, Sean approves): "Add DoBi Updates: $29 for the first year, then $39/yr. Get every new version. Renews yearly; cancel anytime. Refundable within 30 days unless you've downloaded a new version. DoBi works forever either way."

### 3.2 Standalone Updates session (new `api/create-updates-session.js`)

One endpoint for the 7-day add and the later $39 add:

- Input `{from: "cs_…", t?}` (success page or key email) or `{magic: "<token>"}` (from `/updates`, §6.3).
- Server checks the base session (or verifies the magic token), applies §2.2, then creates `mode: subscription`, `ui_mode: form`, `customer: base.customer` when one exists (else `customer_email`), Updates price only, coupon only inside 7 days, `automatic_tax: {enabled: false}` (nontaxable product, so no tax-fee or address requirement), `billing_address_collection: required`, metadata per §2 with `product_line: "updates"`.
- Rendered by `checkout.html?updates=<from|magic>` as a third mode next to `platform` and `edition`.

### 3.3 SSD $199 (`api/create-embedded-session.js`): the risky one

Recommendation: **ship the fallback first.** SSD checkout stays `mode: payment`. The only change is metadata `product_line: "ssd"` so PA can record SSD orders. The success page (non-digital branch) shows the one-click 7-day $29 add, which is the same code as §3.2. Try the combined SSD session only if all of these pass in the spike:

1. `shipping_address_collection` and `shipping_options` accepted in subscription mode with `ui_mode: "form"`.
2. `checkout.sessions.update({shipping_options})` from `update-checkout-shipping.js` works on a subscription session.
3. Shipping lands on the first invoice only, never on the $39 renewal.
4. Tax on $199 + shipping (`txcd_92010001`) is unchanged from PR 23; Updates $0.
5. Combined SSD sessions still don't accept friend codes.

If any fail, the fallback is final and costs nothing extra.

---

## 4. Webhook handling (PA `/stripe-license`)

Events to add to the Stripe webhook endpoint (test first, Sean's change): `invoice_payment.paid`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.dispute.closed`. Existing: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`, `charge.dispute.created`.

| Event | Today (`stripe_fulfill.py`) | New |
|---|---|---|
| `checkout.session.completed` | `_fulfill()`: digital + paid → key email, `stripe_sales` row; else ignored | Branch on `metadata.product_line` and `mode`. **digital, payment**: unchanged, plus `release`, `release_line` columns. **digital, subscription**: same key email (with Updates block), `license_id = st-<cs_id>` (the existing `_license_id()` fallback when `payment_intent` is null), store `invoice_id`, `subscription_id`, insert `updates_subscriptions` row. **updates**: insert `updates_subscriptions` row, send "Updates is on" email (with a download link for Gumroad/SSD owners). **ssd**: insert `ssd_sales` row, no email. |
| `invoice_payment.paid` | n/a | Upsert `stripe_invoice_payments(invoice_id, payment_intent, charge)`; copy PI/charge onto the matching `stripe_sales` row (by `invoice_id`) and `updates_subscriptions.first_invoice_pi`. Re-check `stripe_revocations` for that PI (a refund that arrived first). |
| `invoice.paid` | n/a | `updates_subscriptions.paid_through = max(paid_through, Updates line period.end)`. Renewal count. Optional: disable `automatic_tax` after the first invoice if [V6] shows a fee. |
| `invoice.payment_failed` | n/a | Log only. Stripe sends the customer emails. |
| `customer.subscription.updated` | n/a | Store `status`, `cancel_at_period_end`. |
| `customer.subscription.deleted` | n/a | Store `status=canceled`, `ended_at`. Send "Updates ended, you keep vX" unless `updates_void` is set. |
| `charge.refunded` | full → `revoke(pi)`; partial → key kept | Full: `revoke(pi)` as today, then cancel any Updates subscription tied to that PI (`stripe_sales.subscription_id` for combined, `updates_subscriptions.owner_pi` for separate), `prorate: false`, metadata `updates_void=base_refunded`. Partial: unchanged (Updates-only refunds, §5). |
| `charge.dispute.created` | revoke | Unchanged. |
| `charge.dispute.closed` | n/a | `lost` → cancel the tied subscription, `updates_void=dispute_lost`. `won` → nothing automatic (Sean uses `/admin/unrevoke` as today). |

**Idempotency:** the existing pattern holds (one row per session, `BEGIN IMMEDIATE` claims, byte-identical retries, Resend `Idempotency-Key`). New tables key on Stripe ids (`subscription_id`, `invoice_id`), so replays are upserts. Cancels check status first and treat "already canceled" as success. Event ordering: `invoice.paid` and `invoice_payment.paid` can arrive before `checkout.session.completed`; they upsert by `invoice_id`/`subscription_id` and the session handler joins whatever is there.

**Key issuance when payment sits on an invoice:** the key email no longer waits on the PI. The source plan wanted `st-<pi>` via a PA → Stripe read with 503 retry; I recommend `st-<cs_id>` instead (already how 100%-off orders work), because it removes a blocking outbound call from fulfillment. Revocation by PI still works because `invoice_payment.paid` fills in the PI. Fallback if [V9] shows that event is unusable: PA reads `GET /v1/invoice_payments?invoice=` with the restricted key.

---

## 5. Refunds and auto-cancel

| Case | Rule | Mechanism |
|---|---|---|
| Updates refund request | Only if `now - subscription.start_date <= 30 days` **and** no `upgrade_downloaded` mark. Never on renewals. | Slice 4: PA `POST /admin/updates-refund {subscription_id}` (Bearer `DOBI_ADMIN_SECRET`, run from Sean's machine like `dev/deactivate_license.py`). Checks both conditions and that the paid invoice is the first one; refunds the Updates amount actually paid ($29 or $39) on that invoice's PI; cancels now; sets `updates_void=refunded`. Until then: Sean checks the subscription page, refunds the amount by hand, cancels, and adds `updates_void=refunded` in the dashboard. |
| Base $69/$199 refund | Always full. Auto-cancels Updates. | `charge.refunded` handler (§4). For combined orders the single full refund covers $69 + $29 + tax. For separate Updates (late add, SSD fallback), PA cancels the subscription; the separate Updates charge is refunded by Sean by hand (inside 30 days by definition of the 7-day add, unless an upgrade was downloaded, Q6). |
| Lost dispute | Cancel Updates. | `charge.dispute.closed` (§4). |

Why `updates_void` matters: a refunded subscription still has a paid first invoice with a period end a year out. Without the flag, §1.3's lapsed rule would give a refunded buyer every line released in that year. `entitlement.js` treats `updates_void` set (or a paid invoice with `post_payment_credit_notes_amount >= the Updates line amount`) as `updates.state = none`.

**Upgrade log** (what blocks the refund): written by `/download` itself onto the subscription's metadata using the existing full Vercel key. It's written when `/download` issues a presigned URL for a version whose line is above `baseLine`. First issue sets `upgrade_downloaded`, every issue sets `upgrade_last`. The write happens before the 302; if it fails, the beyond-line download returns "unavailable" (fail closed, so no free upgrade followed by a refund). To keep email link scanners from tripping it, a beyond-line version shows a one-button interstitial ("Download DoBi 1.6.0"); only the button request (`&go=1`) logs and presigns. `HEAD` never logs. PA mirrors the mark into `updates_subscriptions.upgrade_downloaded` on `customer.subscription.updated`.

---

## 6. Emailed upgrade path

### 6.1 Emails (all from PA via Resend; Sean approves each template)

- **Key email:** add an "Updates is on" block for combined orders (renewal date, $39 renewal, refund rule, portal login link) or a "Add Updates for $29 until <date>" block with a signed link `…/checkout?updates=from:<cs>&t=<hmac>` (HMAC over `u1|cs|expiry` with `DOWNLOAD_LINK_SECRET`, verified by `create-updates-session.js`).
- **Updates welcome** (late add, SSD, Gumroad).
- **Magic link** (§6.3).
- **"DoBi vX is out":** new PA admin endpoint `POST /admin/updates-announce {version, dry_run}`. Dry run returns counts by edition and owner kind. A real run mints a fresh 30-day link per subscriber (`download_url()` with the owner's session and edition; `/download` resolves it to vX), links the upgrade tool, and records `(subscription_id, version)` in an `updates_announcements` table so a rerun never double-sends. Recipients: `status = active` and not void. Sean OKs each send.
- **Updates ended ("you keep vX"):** on `customer.subscription.deleted`.
- Stripe sends receipts, failed-payment emails and the upcoming-renewal reminder.

### 6.2 DoBi Upgrade tool

What the code says the tool must carry over (paths relative to the install's `files/` folder, `DOBI_ROOT`; the buyer layout is `DoBi/DoBi.app` or `DoBi/DoBi.bat` next to `DoBi/files/`, per `ssd/run.sh` and `ssd/run.bat`):

| Item | Where | Note |
|---|---|---|
| `dobi-license-key` | `DoBi/` and `files/` | download mode; the launcher copies top-folder → `files/` |
| `.dobi-activation` | `files/` (and top folder on Windows) | machine or drive bound; valid on the same machine/drive |
| `.dobi-license` | `DoBi/` and/or `files/` | SSD mode (`dev/bind_license.py`) |
| `.dobi-clock` | `files/` | eval clock |
| `knowledgebase/uploads/` | `files/` | user PDFs/EPUBs |
| `chat-history/` | `files/` | |
| `situation.json`, `inventory.json` | `files/` | My Setup (off by default in 1.5, files may exist) |

`build.sh` (`_dobi_clone_tree`) and `tests/test_release_safety.py` already list the personal files a build must never ship; the tool reuses that list.

**Re-indexing:** uploads are inserted into the live index and persisted to `files/dobi-index/` (`dobi.py` `upload_pdf()`), which every new version replaces. Recommend an app change in the first version that needs the tool (1.6): on startup, index any file in `knowledgebase/uploads/` not listed in a new `dobi-index/uploads-indexed.json` (reusing `_chunk_user_upload()`), and show progress on the loading page. Then the tool only copies files. Also add a `files/VERSION` file written by `build.sh` from `DOBI_VERSION` (today the version is only in the Mac `Info.plist`), so the tool and support can read it.

**Tool flow** (folder install or a plugged-in drive; Mac `.command`, Windows `.bat` + PowerShell):

1. Find the existing install (argument, or the folder the tool sits next to); read `files/VERSION`; refuse if not a DoBi install.
2. Verify the downloaded zip's SHA256 against the `SHA256SUMS.txt` bundled with the tool (from `release.sh`'s `release-latest/SHA256SUMS.txt`). Refuse on mismatch.
3. Check free space for the extracted size plus margin; refuse if short. Never formats, partitions or erases anything.
4. Extract to a sibling `DoBi-<new>` folder.
5. Copy the table above into it (never move; the old copy stays intact).
6. Launch the new copy; on Windows, clear hidden/system attributes as `run.bat` does.
7. Only after the new copy reaches ready (`.dobi-status` `ready:true`), offer to rename the old folder to `DoBi-<old>-backup` and remind the user they can delete it. Never deletes on its own.

Mac distribution is a risk (Gatekeeper blocks downloaded scripts; shell scripts can't be notarized). Options: a small signed and notarized `DoBi Upgrade.app` built with the existing launcher/signing flow in `release/macos/`, or a `.command` with right-click-Open steps. Decide in slice 5 (Q11). No mailed drives.

### 6.3 Later $39 add (`/updates`)

- `updates.html`: email field → `POST` to a Vercel endpoint that calls PA `POST /updates-owner-lookup` (HMAC-signed with a new shared `UPDATES_LOOKUP_SECRET`). PA looks in `stripe_sales` (status `sent`), `ssd_sales`, `gumroad_sales` (status `sent`), and if found emails a magic link (`m1|email|owner_kind|owner_ref|expiry`, 15 min). Same response whether or not the email is found.
- The magic link opens `checkout?updates=magic:<token>`; `create-updates-session.js` verifies it and creates the $39 session. Single use is not needed: the result only allows paying $39, and the download is useless without the owner's license key.
- Fallbacks (support@): key file signature check, drive serial from Sean's log.

---

## 7. Entitlement check for downloads

`StripeSessionEntitlements.check()` (`api/_digital/entitlement.js`) becomes:

1. Retrieve the session (as today). Accept `product_line` `digital` or `updates`.
2. **Base check.** `mode: payment`: as today (`payment_intent.latest_charge`, refunds, disputes via `disputesCleared()`). `mode: subscription` (combined): find the invoice's payment (§2.3 [V7]) and apply the same paid/refunded/disputed rule. **Without this branch a fully refunded combined order would keep downloading, because `session.payment_intent` is null and today's code skips the charge check.** `product_line: updates`: owner check on `owner_pi` (Stripe owners) or none (Gumroad, which PA already handles through `revoked_licenses` for keys).
3. **Updates state.** Find the subscription: `session.subscription` (combined/standalone), else `subscriptions.list({customer, status: "all"})` filtered to the Updates price. `active`/`trialing` → `active`. Otherwise, the latest paid invoice's Updates line `period.end` → `paidThrough`, state `lapsed`. `updates_void` or a fully credited invoice → `none`.
4. Return `{ allowed, reason, edition, baseLine, updates }`; `download.js` calls `resolveVersion()`.

Cost: 2 to 4 Stripe reads per click, at today's volume no cache is needed; per-instance memo for the duration of one request only. A shared cache would let a refunded or canceled buyer keep downloading for the cache lifetime. If volume grows, the Phase 2 store mentioned in `entitlement.js`'s header (PA tables written by webhooks) replaces live reads behind the same `check()`.

The app never checks anything at runtime and works offline forever. Nothing in `ssd/app/license.py` changes: activation stays one-time, and Updates gates only which zip `/download` hands out.

A test-only `DOWNLOAD_DRY_RUN=1` (refused when `VERCEL_ENV=production`) returns `{version, r2_key, reason}` as JSON instead of presigning, so acceptance tests never presign R2 URLs.

---

## 8. Files to touch

### 8.1 dobi-site

| File | Change |
|---|---|
| `api/lib/*` → `api/_lib/*` | Rename to free 5 function slots; update requires in `create-embedded-session.js`, `create-digital-session.js`, `update-checkout-shipping.js`, `report-client-error.js`, `stripe-publishable-key.js`, `test/*.test.js`. |
| `api/_digital/releases.json` (new) | Manifest (§1.2). |
| `api/_digital/releases.js` (new) | `loadManifest()`, `lineOf()`, `effectiveBaseLine()`, `resolveVersion()`. |
| `api/_digital/digital-config.js` | `RELEASE` → `CURRENT_RELEASE` from manifest; drop `objectKey`; add `GRANDFATHER_LINE`, `UPDATES_LAUNCHED_AT`, `UPDATES_ADD_WINDOW_DAYS = 7`, `UPDATES_REFUND_WINDOW_DAYS = 30`, `updatesEnabled()`. |
| `api/download.js` | Resolve version; interstitial for beyond-line; upgrade log write; dry-run. |
| `api/_digital/entitlement.js` | Subscription-mode base check; Updates state; `product_line: updates`. |
| `api/create-digital-session.js` | `updates: true` branch (§3.1); `release_line` metadata. |
| `api/create-updates-session.js` (new) | §3.2. |
| `api/updates-request.js` (new) | Proxy to PA owner lookup (§6.3). |
| `api/create-embedded-session.js` | Metadata `product_line: "ssd"` only (fallback). |
| `checkout.html` | Checkbox + disclosure, session recreate, `?updates=` mode, hide checkbox with a friend code. |
| `order-success.html` | "Updates is on" block (`updates=1`); 7-day $29 card for digital and SSD. |
| `updates.html` (new), `sitemap.xml` | Later-add page. |
| `faq.html`, `refund.html`, `index.html`, `about.html` | Copy (source plan §9 + §0 row 11). |
| `.env.example` | `UPDATES_ENABLED`, `STRIPE_PRICE_UPDATES_YEARLY`, `STRIPE_COUPON_UPDATES_FIRST_YEAR`, `UPDATES_LOOKUP_SECRET`, `PA_BASE_URL`, `DOWNLOAD_DRY_RUN` (test only). |
| `test/digital-checkout.test.js` | Replace the "object keys follow release.sh artifact names" test with manifest tests. |
| `test/updates.test.js` (new) | Resolver matrix, combined/standalone session params, entitlement branches, upgrade log, 7-day edges, no network. |
| `test/cutover.test.js`, `test/seo.test.js` | New page, copy assertions. |

### 8.2 DoBi

| File | Change |
|---|---|
| `server/stripe_fulfill.py` | §4 handlers, new tables/columns, auto-cancel, key email blocks, `/admin/updates-announce`, `/admin/updates-refund`. |
| `server/app.py` | `/updates-owner-lookup`, magic-link email, restricted-key Stripe client helper (stdlib `urllib`, like the Gumroad API read). |
| `server/tests/test_stripe_updates.py` (new) | Fake Stripe events and API, ordering permutations, idempotency, refund/cancel. |
| `server/README.md` | New events, env vars, tables, admin endpoints. |
| `ssd/app/dobi.py` | Startup upload reconcile + `uploads-indexed.json` (needs `dev/test_packaged_build.sh` on Sean's Mac). |
| `build.sh` | Write `files/VERSION`; ship upgrade tool if bundled. |
| `release/macos/release.sh` | Emit `release-manifest-entry.json` from `SHA256SUMS.txt`; build upgrade-tool zips; fix the Gumroad comment. |
| `release/macos/sign_and_notarize.sh` | Sign/notarize the Mac upgrade tool if it's an app. |
| `tools/upgrade/` (new) | `dobi-upgrade.sh`, `dobi-upgrade.ps1`, `DoBi Upgrade.bat`. |
| `dev/make_release_manifest.py` (new) | Manifest entry from tag + `SHA256SUMS.txt`. |
| `tests/test_upgrade.py` (new) | Linux-runnable fakes: checksum refusal, space refusal, personal files copied, old copy untouched, no format calls. |

### 8.3 PythonAnywhere (prose only; code lives in `DoBi/server/`)

- **Outbound:** PA must reach `api.stripe.com` for cancels, the refund endpoint and (fallback) invoice-payment reads. Resend works today, so outbound HTTP works, but whether the account is free tier (allowlist) or paid isn't in the code **[A]**. Check in the PA Web tab.
- **New env vars:** `STRIPE_API_KEY_TEST`, `STRIPE_API_KEY_LIVE` (restricted keys), `UPDATES_LOOKUP_SECRET`, `STRIPE_PRICE_UPDATES_YEARLY_TEST/LIVE` (to recognize the Updates line), `PORTAL_LOGIN_URL_TEST/LIVE`.
- **Restricted key permissions:** Checkout Sessions read, Invoices read, Charges and PaymentIntents read, Customers read, Subscriptions write, Refunds write (only for `/admin/updates-refund`). Sean creates it.
- **`stripe_sales` new columns** (added via `PRAGMA table_info` + `ALTER TABLE`, the `_SALES_COLUMNS` pattern in `app.py`): `mode`, `release`, `release_line`, `invoice_id`, `charge_id`, `subscription_id`.
- **New tables:**
  - `updates_subscriptions(subscription_id PK, livemode, customer_id, email, owner_kind, owner_ref, owner_pi, edition, base_line, price_kind, status, started_at, paid_through, cancel_at_period_end, ended_at, first_invoice_id, first_invoice_pi, amount_paid_first, upgrade_downloaded, void_reason, updated_at)`
  - `stripe_invoice_payments(invoice_id PK, payment_intent, charge, paid_at)`
  - `ssd_sales(session_id PK, livemode, payment_intent, customer_id, email, platform, created_at, drive_serial, release, bound_at)`; serial and release filled at bind time by a new `POST /admin/ssd-bind {session_id, serial, release}` (or a flag on `dev/bind_license.py` that calls it).
  - `updates_announcements(subscription_id, version, sent_at, message_id, PK(subscription_id, version))`
- **Handlers and endpoints:** §4, §5, §6.
- **Backfill:** one-time admin task to fill `ssd_sales` from past SSD sessions (Stripe list with the restricted key) and set `release_line` on existing `stripe_sales` from session metadata.

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| **Free upgrades through `RELEASE`** (already happened for 1.4.2 → 1.5.1) | Slice 1 first; guard tests; no `current` bump before it's live. |
| Refunded combined order keeps downloading (null `payment_intent`) | Subscription-mode base check in `entitlement.js` lands in the same PR as the combined checkout; test. |
| Refunded Updates keeps a year of lapsed access | `updates_void` / credit-note check (§5). |
| Tax on combined sessions | [V5]; Updates carries `txcd_00000000`; MI acceptance test; standalone sessions have tax off. |
| Stripe Tax fee on $0 renewals | [V6]; disable `automatic_tax` on the subscription after the first invoice if needed. |
| Invoice quirks: one-time item recurring by mistake, proration on later changes | [V1]; never change subscription items after creation; `proration_behavior: none` on any cancel. |
| SSD shipping in subscription mode (shipping on renewals, re-quote failing) | Fallback by default (§3.3). |
| Webhook ordering (invoice events before session completed, refund before PI known) | Upserts keyed by Stripe ids; re-check `stripe_revocations` when a PI is learned. |
| Link scanners mark `upgrade_downloaded` | Interstitial button; `HEAD` never logs. |
| Refund abuse (download new version, then refund) | Log before issue, fail closed; refund endpoint enforces it. Residual: a buyer can download the old line, keep it, and refund the base inside 30 days, same as today. |
| Friend codes + Updates | Checkbox hidden with a code; 7-day add instead (Q4). |
| Key permissions: full `sk_` key on Vercel can do anything, including refunds | Later slice: switch Vercel to a restricted `rk_` key (Checkout Sessions write, Promotion Codes/Coupons read, PaymentIntents/Charges/Disputes/Invoices/Customers read, Subscriptions write). Needs the `startsWith("sk_")` checks relaxed to accept `rk_`. |
| Vercel 12-function cap | `api/lib` → `api/_lib` in slice 1. |
| PA outbound blocked | Event-driven design for fulfillment; outbound only for cancels/refunds; [A] check before slice 2. |
| US auto-renewal laws (annual renewals, promotional price ending) | Renewal reminder on, portal cancel online, disclosure at checkbox. Q8 for Sean; this plan isn't legal advice. |
| Existing-buyer promise in FAQ ("updates included at no extra cost") | Q2. |
| Upgrade tool on Mac blocked by Gatekeeper | Q11; spike in slice 5. |
| Drive space during upgrade | Space check, refuse cleanly. |

---

## 10. Acceptance checks (Stripe TEST mode, Preview deployment with test keys, never Production)

Before any run: assert `STRIPE_SECRET_KEY` on the Preview starts with `sk_test_` (as `test/stripe-integration.test.js` does) and that PA's `DOWNLOAD_BASE_URL_TEST` points at that Preview. Use `DOWNLOAD_DRY_RUN=1` so nothing is presigned.

Test cards: `4242 4242 4242 4242` (success), `4000 0025 0000 3155` (3DS), `4000 0000 0000 9995` (declined at checkout), `4000 0000 0000 0341` (attaches, fails on later charges: renewal failure), `4000 0000 0000 0259` (dispute).

| # | Check | Pass |
|---|---|---|
| 1 | Unchecked digital checkout | Session params identical to today (snapshot test); key email; resolver serves 1.5.1. |
| 2 | Combined checkout, MI 48201 | One invoice: $69 + MI tax, Updates $39 − $10 = $29, Updates tax $0; key email with Updates block; `stripe_sales` has `invoice_id`, PI (after `invoice_payment.paid`), `subscription_id`. |
| 3 | Renewal with test clock | Advance 366 days: invoice $39.00, tax $0, `paid_through` moves a year. |
| 4 | Renewal failure | Swap to `…0341`, advance: retries, then `canceled`; `/download` resolves by old `paid_through`. |
| 5 | Full refund of combined order | Key revoked, `/download` denied, subscription canceled with `updates_void=base_refunded`, no renewal after advancing the clock. |
| 6 | Refund event before PI known | Replay `charge.refunded` before `invoice_payment.paid`: still revoked and canceled. |
| 7 | Updates-only refund (admin endpoint) day 29, no upgrade | $29 refunded, canceled, `updates_void=refunded`, base key still works, resolver gives base line. |
| 8 | Same at day 31, and at day 5 with `upgrade_downloaded` set | Refused. |
| 9 | 7-day window edges | Base `created` at now − 7d + 60s: $29 session. now − 7d − 60s: $39 session, no coupon. Existing active sub: refused. Refunded base: refused. |
| 10 | Friend code + Updates | Checkbox hidden; API with both returns 400; 7-day add works after a 100%-off order. |
| 11 | Lapsed resolution (fixture manifest with fake 1.6.0 at T1 and 1.7.0 at T2) | Paid through between T1 and T2 → 1.6.x latest patch; after T2 → 1.7; never subscribed → 1.5.1; refunded Updates → 1.5.1. |
| 12 | Upgrade log | Beyond-line GET shows interstitial, no mark; `&go=1` sets `upgrade_downloaded` once, `upgrade_last` each time; Stripe write failure → "unavailable"; `HEAD` → no mark. |
| 13 | Dispute lost on combined charge | Revoked on create; canceled on `closed: lost`. |
| 14 | SSD fallback | SSD session has `product_line: ssd`, PA writes `ssd_sales`; success page 7-day add creates a sub on the same customer; full SSD refund cancels it. |
| 15 | Late $39 via `/updates` | Same response for known and unknown emails; magic link expires after 15 min; Gumroad owner (test row) gets a session with `owner_kind: gumroad`. |
| 16 | Announce | Dry run counts; real run sends once per subscriber; rerun sends nothing. |
| 17 | Portal | Login link works; cancel at period end; status `active` + `cancel_at_period_end` then `canceled` at the clock's period end; "you keep vX" email. |
| 18 | Upgrade tool (DoBi, Linux fakes + Sean's Mac/Windows/drive runs) | Bad checksum refused; low space refused; license files, uploads, chat history, My Setup copied; old copy untouched until new launches; uploads searchable after first launch. |

---

## 11. PR slicing

Sizes: S (under ~150 changed lines), M (~150 to 500), L (over 500 or cross-repo). All dobi-site PRs trigger CI automatically (§0 row 10); DoBi CI only when Sean starts it.

| # | Repo | Scope | Size | Depends on | Needs from Sean |
|---|---|---|---|---|---|
| **1a** | dobi-site | `api/lib` → `api/_lib`; `releases.json` + `releases.js`; `download.js` resolves by line with the 1.5 floor; `CURRENT_RELEASE`; guard tests; dry-run flag. No behavior change. | M | none | Merge + deploy OK. Confirm Q1 (floor). |
| **1b** | dobi-site (docs + script only) | Sandbox spike: `scripts/spike-updates-sandbox.sh` (refuses non-test keys) + `docs/spikes/updates-sandbox-results.md` answering [V1] to [V14]. | S | none (parallel with 1a) | OK to create test-mode objects; a test key; OK to use a Preview with test env vars. |
| 2 | DoBi (`server/`) | PA schema, `invoice_payment.paid`/`invoice.paid`/subscription events, combined and standalone fulfillment, `ssd_sales`, restricted-key client, tests. | L | 1b results | Merge; PA restricted test key; PA upload + reload (test events first); add events to the test webhook. |
| 3 | dobi-site | Combined digital checkout, `entitlement.js` subscription branches, Updates-aware resolver, upgrade log + interstitial, `create-updates-session.js` (7-day add), success page, all site copy (FAQ, refund, index, about). Behind `UPDATES_ENABLED`. | L | 1a, 2 | Copy approval; merge; Preview env vars (test price/coupon). |
| 4 | DoBi (`server/`) | Auto-cancel on full refund and lost dispute, key email blocks, welcome email, `/admin/updates-refund`. | M | 2 | Merge; PA upload; email templates. |
| GL | Go-live (no code) | Live product, price, coupon, portal, webhook events, PA live restricted key, Vercel env, `UPDATES_ENABLED=1`, one live purchase + refund. | n/a | 3, 4 | Each live object, env change and the live test purchase. Sales start here. |
| 5 | DoBi | Upload reconcile in `dobi.py`, `files/VERSION`, upgrade tool, manifest script, release.sh changes. | L | none (must land before the first 1.6 release) | Q11 decision; Mac packaging test on Sean's Mac; Windows and drive runs; merge; release. |
| 6 | dobi-site + DoBi | `/updates`, `updates-request.js`, PA owner lookup + magic link. | M | 3 | Merge; PA upload; `UPDATES_LOOKUP_SECRET`. |
| 7 | dobi-site + DoBi | SSD: `product_line: ssd`, 7-day add for SSD on the success page, SSD refund auto-cancel, `/admin/ssd-bind`, backfill. Combined SSD only if [V12] passed. | M | 2, 3 | Merge; PA upload; backfill run OK. |
| 8 | dobi-site | Vercel key → restricted `rk_` (relax `sk_` checks). | S | 3 | New key creation; env swap. |
| 9 | per release | Manifest entry, R2 upload, `current` bump, `/admin/updates-announce`. | S each | 1a, 5 | Upload, merge, each send. |

---

## 12. Open questions for Sean

1. **Existing buyers' line.** Every Stripe buyer since Nov 30, including the 1.4.2 buyers, can download 1.5.1 today. Recommend treating every owner who bought before Updates launches (Stripe, Gumroad, SSD) as line 1.5, so 1.6 is the first paid upgrade. Alternative: pin 1.4.2 buyers back to 1.4 (their links would start serving 1.4.2 again, after some already took 1.5.1). Which?
2. **The FAQ promise.** `faq.html` says "Ongoing updates and improvements are included with your purchase at no extra cost. Major new versions of DoBi may be released separately." Do existing buyers keep anything beyond their line (e.g. one free minor version), or does the new rule apply to them as is? New copy goes live with slice 3.
3. **Buyers between day 7 and day 30.** $39 as decided, or $29 up to the 30-day refund window?
4. **Friend codes with Updates.** OK that the checkbox hides on friend-code links and those buyers use the 7-day $29 add? Should a 100%-off friend order (FRIENDS) get the $29 add at all?
5. **Gumroad owners.** Line 1.5 (Q1) or 1.4? Eligible for $29 or $39 only?
6. **What counts as "upgrade downloaded".** Recommend: a presigned link issued after the interstitial button, for any version above the buyer's line. OK? And does it also block refunding a separate (SSD-fallback) Updates charge when the base is refunded?
7. **Renewal reminders.** Turn on Stripe's upcoming-renewal email (days per [V13])? Also send our own reminder before the first $39 renewal (the "promotional price ending" case)?
8. **Auto-renewal law check.** Want a quick legal read on annual auto-renewal notice and cancellation rules for US buyers before go-live?
9. **Gumroad.** Are all Gumroad listings unpublished, and can Gumroad buyers still download files from their Gumroad library? If yes, which version is attached there? Can `/gumroad-license` be retired?
10. **Manifest location.** Committed in dobi-site with an R2 mirror (recommended), or R2 as source of truth?
11. **Upgrade tool on Mac.** Signed + notarized `DoBi Upgrade.app` (more build work, no Gatekeeper prompt) or a `.command` with right-click-Open steps?
12. **dobi-site CI.** `stripe-ci.yml` runs on every PR and push to main. Keep it, or switch to `workflow_dispatch` to match DoBi?
13. **Cancel flow.** Stripe's no-code portal login link (email code) in emails and on `/updates`, or a "Manage" button that needs a magic link first?
14. **SSD drive log.** Is a `/admin/ssd-bind` call (or a `bind_license.py` flag) at bind time workable, or do you keep the serial/version log elsewhere?
15. **Gifts and multiple households.** Manual for now (source plan). One subscription covers every DoBi a customer owns, but downloads follow each purchase's session. A buyer with two purchases on different emails needs support to link them. OK?
