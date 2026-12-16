# DoBi Updates — Stripe sandbox spike results (B-21 slice 1b)

Operator fills this in after running `scripts/spikes/updates-sandbox-spike.mjs` in **Stripe test mode** with a restricted or secret test key. Machine-readable output is appended to `./updates-sandbox-results.json` in the working directory.

## How to run

1. Export a test key only (never live):

   ```bash
   export STRIPE_API_KEY='sk_test_…'   # or rk_test_…
   ```

2. The script refuses to start unless the key starts with `sk_test_` or `rk_test_`. It also aborts if any Stripe response has `livemode: true`.

3. From the repo root (or any directory; results file is written to the current working directory):

   ```bash
   node scripts/spikes/updates-sandbox-spike.mjs setup
   node scripts/spikes/updates-sandbox-spike.mjs api
   node scripts/spikes/updates-sandbox-spike.mjs sessions   # prints cs_… and hosted URL
   # optional: complete checkout in browser (4242…, Detroit MI 48201)
   node scripts/spikes/updates-sandbox-spike.mjs verify cs_…
   node scripts/spikes/updates-sandbox-spike.mjs cleanup
   ```

4. Stripe API version header: `2026-03-25.dahlia` (matches dobi-site checkout code).

## Run log (2026-12-16, Stripe test mode, account "DoBi AI sandbox")

- `setup` with the PR script: OK. Created Updates product `prod_VoyfNBvbUVfQpK`, yearly price `price_1UnKiILCgXGI3lkMBzfuTUYw` (lookup `dobi_updates_yearly_v1`), coupon `UPDATES_FIRST_YEAR_10`, spike digital $69 `price_1UnKiKLCgXGI3lkMdhTSFcJM`, spike SSD $199 `price_1UnKiLLCgXGI3lkMl2CvhwpR`, portal config `bpc_1UnKiMLCgXGI3lkM1Uhil8HX`. Stripe Tax active, existing MI registration reused.
- `api` with the PR script: **aborted** after the probes with `Received unknown parameter: metadata` (test clock create). Rerun on a locally patched copy.
- `api`, patched copy: got past the clock, then aborted with `The customer does not have a payment method with the ID pm_… The payment method must be attached` (default PM set to the literal `pm_card_visa`). Patched again.
- `api`, patched copy: completed, exit 0. Local patches: dropped `metadata` from test clock create; V11 probe no longer sends `success_url` with `ui_mode: form`; default payment method set to the id returned by the attach call.
- `sessions` with the PR script: **failed**, `The ui_mode value \`hosted\` is no longer supported. Use \`hosted_page\` instead.` Patched copy created hosted session `cs_test_b0fq4jj6ziM0Dw3y350m2y46xEdhCwWnyhITo0LetWXWLT71QmH9Hd9Kej`.
- Hosted session completed in a browser with test card 4242… and a Clarkston, MI 48346 billing address (still Michigan). Paid at 11:09 AM ET: `status: complete`, `payment_status: paid`. The page showed the "Sandbox" badge next to "DoBi AI sandbox". Order summary: DoBi Digital (spike) $69.00; DoBi Updates "Billed annually", "First year price (-$10.00)", $39.00; subtotal $108.00; discount "First year price" -$10.00 ("$10.00 off for a year"); heading "Then $39.00 per year starting next year". After the address was entered the browser agent read Tax $0.00 and total due today $98.00, but Stripe charged **$102.14**: session `amount_total` 10214, `total_details.amount_tax` 414, digital line `amount_tax` 414, Updates line `amount_tax` 0, charge and invoice 10214. Treat the $0.00 reading as a misread or a read before tax recalculated; the charged amounts confirm V5. After Subscribe, Stripe redirected to `success_url` (`https://example.invalid/ok?session_id={CHECKOUT_SESSION_ID}`); the browser then showed an error page, so whether `session_id` was appended was not observed.
- `verify` with the PR script on that session: exit 0.
- `cleanup` **not run**; the objects are kept for slice 2.

Because several script checks read the wrong fields, the verdicts below come from reading the Stripe objects directly (read-only GETs), not from the script's own PASS/FAIL.

## Spike checks ([V1]–[V14])

| ID | Claim (from plan) | How checked | Result | Evidence / ids | Plan impact |
| --- | --- | --- | --- | --- | --- |
| V1 | Subscription mode with one one-time and one recurring price puts both on the first invoice; `payment_status: paid` on completed Checkout | API emulation (subscription + `add_invoice_items`) and completed hosted Checkout | **PASS** | Emulation invoice `in_1UnKj7LCgXGI3lkMldGzSLxI`: lines $69 digital + $39 Updates, paid. Hosted session `cs_test_b0fq…`: `complete`/`paid`, invoice `in_1UnKlQLCgXGI3lkMSWJ3fP4a` has both lines. Script printed V1 as "paid" in `api` because `recordCheck` lets `detail.status` overwrite the verdict. | None. Combined checkout works. |
| V2 | `customer_creation` and `payment_intent_data` rejected in subscription mode; customer always created | Probe session creates; completed session | **PASS** | Errors: "`customer_creation` can only be used in `payment` mode." and "You can not pass `payment_intent_data` in `subscription` mode." Completed session has `customer: cus_Voyi0rA2TbJoMH`, `payment_intent: null`. | Slice 2 must drop both params for combined sessions. Session metadata is not copied to the PI, so key metadata has to live on the session/subscription. |
| V3 | Coupon `applies_to` discounts only Updates ($29 first year); renewal invoice $39 | Emulation first invoice + clock advance 366d; hosted session lines | **PASS** | First invoice: digital line `discount_amounts` 0, Updates line `discount_amounts` 1000; `total_discount_amounts` 1000. Renewal `in_1UnKjELCgXGI3lkMUMQv85oJ`: `subscription_cycle`, $39.00, no discount. Hosted session lines: digital 6900/0 discount, Updates 3900/1000 discount. | None. Option A (once coupon on $39) works. Note: line `amount` stays the pre-discount 3900; read `discount_amounts`. The script's FAIL was a field bug plus reading the first invoice as the renewal before the clock finished. |
| V4 | One `discounts` entry; `discounts` + `allow_promotion_codes` rejected | Probe session creates | **PASS** | "Array discounts exceeded maximum 1 allowed elements." and "You may only specify one of these parameters: allow_promotion_codes, discounts." | Confirms friend-code links can't also carry the $29 coupon; plan's hide-checkbox + 7-day add stands. |
| V5 | MI: tax on $69 (digital) line, $0 on Updates; same pattern on renewal where applicable | Invoice line taxes, emulation + hosted; renewal | **PASS** | First invoices (MI 48201 emulation, MI 48346 hosted): digital line tax 414 (6%, `standard_rated`), Updates line tax 0 (`not_collecting`, `txcd_00000000`). Renewal: Updates tax 0. Totals: 10214 = 6900 + 2900 + 414. | None. Tax lives in line `taxes[]` / invoice `total_taxes[]` in this API version, not `tax_amounts`. |
| V6 | Stripe Tax fee on $0-tax renewal with `automatic_tax`; disabling `automatic_tax` after first invoice | Renewal totals; `subscriptions.update` | **PARTIAL** | Renewal $39.00, tax 0, `automatic_tax.enabled: true`. Charge balance transactions show only "Stripe processing fees" (326 on first charge, 143 on renewal); no Tax fee line, so the Tax fee can't be seen from the API (it's billed separately). `automatic_tax[enabled]=false` accepted once the clock was idle (`liability` becomes null). Script's attempt failed only because the clock was still advancing. | Turning `automatic_tax` off after the first invoice is technically clean, but only worth it if the Stripe Tax fee applies; check the Dashboard billing/usage for Tax fees. Needs Sean/Dashboard. |
| V7 | `session.payment_intent` null; pay path invoice → `invoice_payments` → PI → charge; call count | Emulation + verify | **PASS** | Hosted session `payment_intent: null`, `invoice: in_1UnKlQ…`; `GET /v1/invoice_payments?invoice=…` → `inpay_1UnKlSLCgXGI3lkMFPTNOtyi` with `payment.payment_intent: pi_3UnKlQLCgXGI3lkM15HrCmVk`. 4 calls invoice→charge in `api`; 2 in `verify` (session already has the invoice). Reverse lookup works: `GET /v1/invoice_payments?payment[type]=payment_intent&payment[payment_intent]=pi_…` returns the invoice payment. | Slice 3/4 can map PI → invoice → subscription without storing the PI up front. |
| V8 | `charge.payment_intent` set; partial refund on PI; `charge.refunded` payload fields | Partial refund of 6900 on emulation PI | **PASS** | Refund `re_3UnKj8LCgXGI3lkM0WbrhbVY` succeeded. `charge.refunded` `evt_3UnKj8LCgXGI3lkM0O0gVcPx` object is a Charge: `payment_intent: pi_3UnKj8…`, `amount: 10214`, `amount_refunded: 6900`, `refunded: false`, `customer`; **no `invoice` field, no `refunds` list**. `previous_attributes`: `amount_refunded: 0`. Charge and PI have no `invoice` field; PI links via `payment_details.order_reference = in_…`. | Slice 4 refund handler: partial vs full from `amount_refunded` vs `amount`; to find the subscription go charge.payment_intent → `invoice_payments` by PI → invoice → `parent.subscription_details.subscription`. |
| V9 | Event names/payloads for webhook types in plan §4 | `/v1/events` | **PASS (partial coverage)** | Seen: `invoice_payment.paid` (object `invoice_payment`, `invoice`, `payment.payment_intent`), `invoice.paid` (subscription at `parent.subscription_details.subscription`, metadata at `parent.subscription_details.metadata`; no top-level `subscription`, `payment_intent`, `charge`; `payments` not included), `customer.subscription.updated`, `checkout.session.completed` (`mode: subscription`, `payment_intent: null`, `invoice`, `subscription`, metadata), `charge.refunded`, `customer.subscription.created`, `invoice.upcoming`. Not produced: `invoice.payment_failed`, `customer.subscription.deleted`, `charge.dispute.created/closed`, `checkout.session.async_payment_succeeded`. Ordering surprise: for the hosted Checkout, `invoice_payment.paid` was created **48 s after** `checkout.session.completed` and `invoice.paid` (11:10:02 vs 11:09:14 ET). In the API emulation it was in the same second. | Slice 3 must not assume `invoice_payment.paid` arrives with the session event; store invoice/subscription on the session event and attach the PI when `invoice_payment.paid` lands (the plan's upsert design handles this). Event payloads use the account default version `2026-02-25.clover` (webhook endpoint `api_version: null`), not the `dahlia` request version. Endpoint currently has 4 events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`, `charge.dispute.created`. |
| V10 | Where `current_period_end` lives (subscription items vs top-level; invoice line `period.end`) | Subscription + invoice retrieve | **PASS** | No top-level `subscription.current_period_end`. `items.data[0].current_period_end` = 1828973351 on the hosted subscription (1 year out); = 1860595607 on the emulation subscription after renewal. Updates invoice line `period.end` equals the item period end for that invoice. Line price is at `pricing.price_details.price`, not `line.price`. | Slice 3: read `items.data[].current_period_end` and the Updates line `period.end`. |
| V11 | `ui_mode: "form"` supports subscription combined checkout | Probe session create | **PASS (API only)** | PR script FAILed because it sent `success_url`, which form mode rejects ("The following parameters are not supported with `ui_mode: form`: success_url."). Without it, form + subscription session `cs_test_b0S8Wr…` was created with the same lines/discount. The "then $39/year" display was not visually checked in form mode (it renders embedded, no hosted URL). The hosted page did show "Then $39.00 per year starting next year" and "Billed annually" on the Updates line. Also: `ui_mode: hosted` is rejected; use `hosted_page`. | Slice 2 uses `ui_mode: "form"` + `return_url`, no `success_url`. Visual check of the recurring wording on a Preview is still open. |
| V12 | SSD-style `shipping_address_collection` + `shipping_options` in subscription mode | Probe session create + extra probe | **FAIL** | "`shipping_options` can only be used in payment mode." Extra probe: subscription mode **with `shipping_address_collection` only** is accepted (`cs_test_b01Lqo…`), but without `shipping_options` there is no shipping charge, and `update-checkout-shipping.js` works by updating `shipping_options`. | Combined SSD checkout is not viable as designed. Ship the plan's fallback: SSD stays `mode: payment`, 7-day $29 add on the success page. |
| V13 | Upcoming-renewal reminder email setting and day options | **MANUAL** — Stripe Dashboard → Billing → Subscriptions | **NOT CHECKED** | Dashboard only. | Needs Sean (or someone with Dashboard access). |
| V14 | Subscription search by metadata in test mode | `GET /v1/subscriptions/search` | **PASS** | Immediately after creation the search returned no rows (index lag); seconds later `metadata['spike']:'b21'` returned `sub_1UnKj7LCgXGI3lkM5YiGh3A9`. The script recorded PASS with an empty list. | Fine as a fallback; don't rely on search right after creation. |

## Surprises

1. **Script bugs (PR #29 as committed cannot complete the spike):**
   - test clock create sends `metadata`, which test clocks reject → `api` aborts.
   - default payment method set to literal `pm_card_visa` instead of the attached PM id → `api` aborts.
   - `sessions` sends `ui_mode: "hosted"`, rejected; must be `hosted_page`.
   - V11 probe sends `success_url` with `ui_mode: form` → false FAIL.
   - no wait for test clock advance → renewal read as the first invoice.
   - reads `line.tax_amounts` and `line.price`; this API version uses `line.taxes` and `line.pricing.price_details.price`; coupon effect is in `discount_amounts`.
   - `recordCheck` spreads `detail` after `status`, so `detail.status` overwrites the verdict.
   - V14 PASS even with zero results.
   - `cleanup` matches clocks by `metadata.spike`, which clocks can't carry, so it would never delete the spike clocks (match `name` prefix `b21-emulation-` instead).
   - main-module check depends on the file name containing `updates-sandbox-spike.mjs`; a renamed copy exits 0 silently.
2. Line `amount` is pre-discount; the Updates line shows 3900 even when charged 2900.
3. `invoice_payment.paid` lagged the Checkout completion by ~48 s.
4. Webhook/event payloads are rendered at `2026-02-25.clover` (account default).
5. The spike portal config `bpc_1UnKiMLCgXGI3lkM1Uhil8HX` is the only portal configuration in the sandbox and is `is_default: true`.
6. Charge and PaymentIntent objects no longer carry `invoice`; PI exposes the invoice as `payment_details.order_reference`.

## Decisions needed

- SSD: accept the fallback (SSD `mode: payment` + 7-day $29 add), since combined SSD can't charge shipping (V12).
- V6: whether to turn `automatic_tax` off after the first invoice; depends on whether Stripe bills a Tax fee on $0-tax renewals (Dashboard).
- V13: upcoming-renewal reminder setting (Dashboard).
- Whether to fix the script bugs in PR #29 before merge (docs/script only; not required for slices 2–4 if they rely on this results doc).

## Objects left in the sandbox (cleanup not run)

Products `prod_VoyfNBvbUVfQpK`, `prod_VoyfFxzUYSQeST`, `prod_Voyfs9lgr3gMkw`; prices `price_1UnKiILCgXGI3lkMBzfuTUYw`, `price_1UnKiKLCgXGI3lkMdhTSFcJM`, `price_1UnKiLLCgXGI3lkMl2CvhwpR`; coupon `UPDATES_FIRST_YEAR_10`; portal `bpc_1UnKiMLCgXGI3lkM1Uhil8HX`; clocks `clock_1UnKj5LCgXGI3lkMYZ03TaqX`, `clock_1UnKiuLCgXGI3lkMWBiuRLp0`; customers `cus_VoygIQZI5ZAfRc`, `cus_VoygXz8oIhEik2`, `cus_Voyi0rA2TbJoMH`; subscriptions `sub_1UnKj7LCgXGI3lkM5YiGh3A9`, `sub_1UnKlRLCgXGI3lkMqbwj1Hih`; open probe sessions.

To clean up later: `STRIPE_API_KEY="$DOBI_STRIPE_TEST_SECRET_KEY" node scripts/spikes/updates-sandbox-spike.mjs cleanup` (cancels `spike=b21` subscriptions; clocks need manual deletion by name `b21-emulation-*` because of the cleanup bug above).
