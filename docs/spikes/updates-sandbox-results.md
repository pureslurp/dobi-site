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

## Spike checks ([V1]–[V14])

| ID | Claim (from plan) | How checked | Result | Evidence / ids | Plan impact |
| --- | --- | --- | --- | --- | --- |
| V1 | Subscription mode with one one-time and one recurring price puts both on the first invoice; `payment_status: paid` on completed Checkout | `api` emulation via test clock + subscription; `verify` after hosted Checkout | TBD | TBD | TBD |
| V2 | `customer_creation` and `payment_intent_data` rejected in subscription mode; customer always created | `api` probe Checkout creates; `verify` on completed session | TBD | TBD | TBD |
| V3 | Coupon `applies_to` discounts only Updates ($29 first year); renewal invoice $39 | `api` invoice line amounts + clock advance 366d | TBD | TBD | TBD |
| V4 | One `discounts` entry; `discounts` + `allow_promotion_codes` rejected | `api` probe Checkout creates | TBD | TBD | TBD |
| V5 | MI: tax on $69 (digital) line, $0 on Updates; same pattern on renewal where applicable | `api` / `verify` invoice line `tax_amounts` | TBD | TBD | TBD |
| V6 | Stripe Tax fee on $0-tax renewal with `automatic_tax`; disabling `automatic_tax` after first invoice | `api` renewal totals + `subscriptions.update` | TBD | TBD | TBD |
| V7 | `session.payment_intent` null; pay path invoice → `invoice_payments` → PI → charge; call count | `api` / `verify` | TBD | TBD | TBD |
| V8 | `charge.payment_intent` set; partial refund on PI; `charge.refunded` payload fields | `api` partial refund + events list | TBD | TBD | TBD |
| V9 | Event names/payloads for webhook types in plan §4 | `api` lists `/v1/events` since run start | TBD | TBD | TBD |
| V10 | Where `current_period_end` lives (subscription items vs top-level; invoice line `period.end`) | `api` subscription + invoice retrieve | TBD | TBD | TBD |
| V11 | `ui_mode: "form"` supports subscription combined checkout | `api` probe session create | TBD | TBD | TBD |
| V12 | SSD-style `shipping_address_collection` + `shipping_options` in subscription mode | `api` probe session create | TBD | TBD | TBD |
| V13 | Upcoming-renewal reminder email setting and day options | **MANUAL** — Stripe Dashboard → Billing → Subscriptions | TBD | TBD | TBD |
| V14 | Subscription search by metadata in test mode | `api` `GET /v1/subscriptions/search` | TBD | TBD | TBD |

## Surprises

_TBD after the run (anything that contradicts the plan or required a workaround)._

## Decisions needed

_TBD (e.g. SSD combined checkout vs fallback, automatic_tax off after first invoice, embedded vs hosted for production)._