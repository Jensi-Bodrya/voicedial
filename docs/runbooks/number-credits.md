# Campaign number purchases

The dashboard's **Numbers & credits** page (`/app/plan`) offers each country in the
first way available, and charges **300 workspace credits per newly acquired number**. For an
India workspace one credit is ₹1, so a number costs ₹300; US and Canada workspaces see the
same 300 credits priced in dollars (see *Buying credits* below). The ways to get a number:

1. Platform pool numbers, claimed at once.
2. A live purchase. US/Canada buys from Telnyx whenever `TELNYX_API_KEY` and
   `TELNYX_CONNECTION_ID` are set. India buys from Plivo only for a workspace with its
   own provisioned subaccount, accepted compliance application and XML application.
3. A request, charged up front and fulfilled by the team within 24 hours. The API refuses
   a request while the first two can provide a number.

## Why India is usually a request

Plivo's India rules treat a platform like VoiceDial as a reseller, which needs a
[separate compliance application per customer](https://www.plivo.com/docs/numbers/rent-india-numbers),
attached to that customer's subaccount. Searching works with the main account, but
buying a number under the platform's own KYC for a customer is not allowed. The product
does not collect customer KYC documents, so a workspace stays on requests until it has
been provisioned as described below. Telnyx also sells Indian numbers, but with
business KYC and a 12-month minimum commitment, and this platform routes all +91 calls
through Plivo.

## Fulfilling a requested number

Requests are logged as `number_request_created` and, when `NUMBER_REQUEST_WEBHOOK_URL`
is set, posted to that webhook. All three routes need `x-internal-token`:

```bash
# The queue, oldest first
curl -H "x-internal-token: $TOKEN" $API/api/v1/internal/number-requests

# Buy the number in the provider's console (for India, file the customer's KYC first),
# assign it to the voice application, then attach it to the workspace. This does not charge again.
curl -X POST -H "x-internal-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"e164":"+918012345678"}' $API/api/v1/internal/number-requests/$ID/fulfil

# If it cannot be provided, return the credits. This can only happen once.
curl -X POST -H "x-internal-token: $TOKEN" $API/api/v1/internal/number-requests/$ID/cancel
```
Supplier setup fees and monthly rental rates are never returned by the API.
Recurring supplier rental remains a platform cost; recurring credit charges and
subscription checkout are not implemented by this change.

Apply migration `0004_number_credits.sql` before deploying API and web updates.
Purchases made before the price change keep the credits recorded on them, so a refund of an
older pending order returns its original 500 credits.
Existing workspaces start with zero credits. Do not infer a paid balance from
registration, a browser request, or an unverified payment.

## Workspace provisioning

Set main-account `PLIVO_AUTH_ID` and `PLIVO_AUTH_TOKEN` on the API. For each
workspace, create an enabled Plivo subaccount, obtain approved India KYC for
that customer's entity, and configure its Plivo XML application's answer,
hangup, and fallback URLs as in `docs/pilot/voice-provider-setup.md`.

A trusted billing/admin backend calls `POST /api/v1/internal/plan/provision`
with `x-internal-token` set to the deployment's `INTERNAL_SERVICE_TOKEN`:

```json
{
  "organisationId": "workspace-id",
  "reference": "unique-paid-invoice-or-admin-allocation-reference",
  "credits": 1000,
  "plivoSubaccount": "SA...",
  "plivoComplianceId": "accepted-compliance-application-uuid",
  "plivoApplicationId": "123456789"
}
```

Use `credits: 0` to configure provisioning without funding the account. Repeat
calls with the same reference have no effect; use a new reference for each
verified allocation. The browser cannot allocate credits. Subaccounts are
unique to workspaces and cannot be changed after linking. Provider KYC approval
is checked by Plivo at purchase; rejected purchases return reserved credits.

## Purchase and recovery

`POST /api/v1/phone-numbers/india/purchases` accepts an E.164 Indian number,
UUID `idempotencyKey`, and `confirmCredits: 300`. Owner/admin permission is
required. The server reserves exactly 300 credits in a transaction, creates a
persistent order, then issues one provider purchase. It confirms ownership and
voice activation before adding the number to the campaign caller-ID inventory.
A repeated purchase key never issues another purchase or debit. A number can
have only one pending/successful purchase globally. Different purchases lock
the workspace credit account to prevent overspending.

A definite provider rejection returns the credits once. Timeouts, malformed
success responses, server errors, and delayed activation retain the reservation.
The page keeps calling
`POST /api/v1/phone-numbers/purchases/:id/reconcile` while it is open; this checks
ownership without issuing another purchase. After success, no additional credits are used.

If a pending order was definitively rejected, support must confirm that outcome
in Plivo before calling
`POST /api/v1/internal/plan/purchases/:id/refund`, with the internal token and
`{"providerRejectionConfirmed": true}`. This only refunds pending/failed orders,
is idempotent, and cannot refund a successful acquisition. Never refund an
uncertain purchase merely because a request timed out or a lookup returned 404.

Tests in `apps/api/src/number-routes.test.ts` use an isolated PGlite database;
they do not use a deployment database. Browser tests in `apps/web/e2e/plan.spec.ts`
mock API calls and never buy real numbers.


## Calling usage

Phone calls use 5 credits/minute, prorated by each connected second (30s = 2.5 credits).
Each credit is stored as 60 integer units; a second costs 5 units, avoiding per-call rounding.
Before dialing, the account is locked and credits for the affordable maximum duration are
reserved. Concurrent calls share the same available balance. The time limit is passed to
the calling service; insufficient credit prevents dialing. Browser playground calls are excluded.
Signed completion events settle the actual duration once and return unused credits. For
international calls, signed answer/end timestamps measure connected time; ringing is excluded.
Unsigned legacy callbacks trigger an authenticated call-detail lookup before charging.
Retries cannot charge twice. Definite start rejections return the reservation; uncertain
network failures retain it until confirmed. Historical call records without a hold are not charged.
If a service overruns the duration limit, actual usage may make the balance negative; further
calls and number purchases remain blocked until credit is added.

Trusted support can POST `/api/v1/internal/plan/calls/:id/reconcile` with `x-internal-token`
to fetch final call details and settle a missing callback. It never accepts duration from the
request body. Missing details remain pending; monitor reserved calls and reconcile when the
service has published its final record. Rental charges apply on number acquisition; this
change does not schedule recurring renewal debits.

Apply database migrations before deploying the API. Migration 0005 converts existing credit
balances and ledger entries to integer units without changing their credit value. Previous
number reservations retain their original recorded charge for refunds.


## Workspace location and currency

Each workspace has a location in **Settings → Workspace location**: India, United States or
Canada (`organisation.country`, constrained by migration `0008_credit_orders.sql`). The
location sets the billing currency everywhere in the dashboard:

| Location | Currency | 100 credits | Number (300 credits) | Calling (5 credits/min) |
| --- | --- | --- | --- | --- |
| India | INR | ₹100 | ₹300 | ₹5 per minute |
| United States / Canada | USD | $1 | $3 | $0.05 per minute |

The INR and USD pack prices come from `CREDIT_PACK_PRICE_INR_PAISE` and
`CREDIT_PACK_PRICE_USD_CENTS`. Credits themselves are currency-neutral. Owners and admins can
change the location freely until the workspace has a paid credit order. After that, the
currency is fixed and `PATCH /api/v1/organisations/:id` returns 409 for a change that would
switch it. Moving between US and Canada is still allowed. Support can change it in the
database if a customer really needs a different currency.

## Buying credits (Dodo Payments)

Owners and admins buy credits in the **Buy credits** section of **Numbers & credits**. They can pick a pack (300, 1,000, 2,500 or
5,000 credits) or enter any multiple of 100, up to 100,000.

Setup:

1. In the Dodo Payments dashboard, create two one-time products: "100 credits" at ₹100 (INR)
   and at $1 (USD), or at whatever you set in the two price variables. Put their IDs in
   `DODO_CREDITS_PRODUCT_INR` and `DODO_CREDITS_PRODUCT_USD`.
2. Set `DODO_PAYMENTS_API_KEY` and `DODO_PAYMENTS_ENVIRONMENT` (`test_mode` or `live_mode`).
3. Add a webhook endpoint at `<API_PUBLIC_BASE_URL>/api/v1/webhooks/dodo` subscribed to
   `payment.succeeded` and `payment.failed`, and put its signing secret (`whsec_...`) in
   `DODO_PAYMENTS_WEBHOOK_KEY`.
4. `APP_BASE_URL` must be the public dashboard origin; checkout returns to `/app/plan`.

Checkout stays disabled for a currency until the API key, the webhook key and that currency's
product are all set.

Flow:

- `POST /api/v1/billing/checkout` with `{ "credits": 1000 }` creates a pending `credit_order`
  in the workspace currency. It then opens a Dodo checkout for `credits / 100` units of that
  currency's product, passing `credit_order_id` in the metadata. The browser goes to the
  hosted checkout page.
- The `/api/v1/webhooks/dodo` handler checks the Standard Webhooks signature, with a 5-minute
  timestamp window. It then **re-reads the payment from Dodo** (`GET /payments/:id`) and
  applies that payment, never the webhook body.
- A succeeded payment credits `quantity × 100` credits once, through the ledger reference
  `dodo:<payment_id>`. It must be for the order's currency and its credits product; a mismatch
  is logged as `dodo_payment_mismatch` and credits nothing. A failed or cancelled payment marks
  a pending order failed. A later successful retry on the same checkout still pays the order.
- When the customer returns, the dashboard calls
  `POST /api/v1/billing/orders/:id/reconcile` with the `payment_id` that Dodo appends to the
  return URL. This confirms the payment with Dodo, so credits appear even if the webhook is
  late. Repeating it, or the webhook, never credits twice.

Taxes are handled by Dodo as merchant of record. The customer may pay more than the pack price,
but the workspace receives the credits for the packs it bought.

Tests: `apps/api/src/billing.test.ts` (PGlite plus a fake Dodo client) and the credit tests in
`apps/web/e2e/plan.spec.ts` (mocked API). Neither contacts Dodo.
