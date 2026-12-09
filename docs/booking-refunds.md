# Cancellation refunds

Eligible booking cancellations return the full collected amount to its payment source. A ₹1,000 booking paid with ₹300 wallet + ₹700 Razorpay returns ₹300 to the Docnity wallet and requests a ₹700 refund to the original Razorpay payment source. Uncollected online/COD portions are closed without a refund. Cash/manual QR collections are recorded as `REVIEW` for an operator; they cannot be refunded through Razorpay.

Doctor, nursing and generic service cancellation save refund intent in the same database transaction as cancellation. A worker runs every 15 seconds, handles 50 due records per batch, and resumes after restarts. No historical cancellation backfill is performed automatically.

## Backend environment

Set these in `D:\docnityBE\.env` or the deployed backend's secret store:

```dotenv
RAZORPAY_MODE=test
RAZORPAY_KEY_ID=rzp_test_REPLACE_WITH_YOUR_KEY
RAZORPAY_KEY_SECRET=REPLACE_WITH_YOUR_TEST_SECRET
RAZORPAY_WEBHOOK_SECRET=REPLACE_WITH_YOUR_TEST_WEBHOOK_SECRET
BOOKING_AUTO_REFUNDS_ENABLED=true
```

The existing `DATABASE_URL`, `JWT_SECRET` and `ENCRYPTION_KEY` remain required. Automatic online refunds default to disabled until explicitly enabled; wallet refunds still run. The backend refuses to start if automatic refunds are enabled with keys that do not match the configured mode. Do not put the key secret or webhook secret in Flutter or `NEXT_PUBLIC_*` variables. Mobile checkout continues using the public key returned by the backend.

In production use `RAZORPAY_MODE=live`, an `rzp_live_*` key and its matching secret, and the live dashboard webhook secret. Keep API credentials stable until queued refunds are drained: a payment belongs to the Razorpay account/mode which captured it. Use separate databases for test and live deployments. Normal refunds return to the original payment instrument; no payout API key or beneficiary bank account is needed.

## Database rollout

Apply the migration before starting the new backend. This project's connected database has older migration-history drift; do **not** run all pending migrations blindly. From the backend folder:

```powershell
node node_modules/prisma/build/index.js generate
node scripts/apply-booking-refunds-migration.cjs
node scripts/check-refunds.cjs
```

The migration script creates only `booking_refunds`, its constraints and indexes, then resolves `202610160003_booking_refunds` in Prisma history. It does not cancel bookings, enqueue historical refunds, or move money. It refuses an existing untracked table rather than assuming its schema is correct. If schema creation succeeds but history resolution fails, inspect the table and resolve that single migration after verification. Restart/build the backend after configuration; the worker lives in `src/server.ts`, so API-only processes that do not run that entry point need the worker entry point too.

## Razorpay dashboard

In the matching test/live dashboard configure a publicly reachable HTTPS webhook:

```text
https://YOUR_BACKEND_HOST/api/v1/payments/webhook
```

Subscribe to `payment.captured`, `payment.failed`, `refund.created`, `refund.processed` and `refund.failed`. Put that endpoint's webhook signing secret in `RAZORPAY_WEBHOOK_SECRET`; it is separate from the API key secret. Keep the raw request body intact through the proxy and Express middleware. Invalid signatures are rejected; transient processing failures return HTTP 500 for gateway retry. Refund polling also recovers from missed webhook delivery. Ensure the Razorpay account has sufficient available refund balance; account restrictions or a failed gateway refund require operator review.

## State, retries and operations

`QUEUED` → `SUBMITTED` → `PROCESSED`; transient failures enter `RETRY`, definitive gateway 4xx errors and exhausted retries enter `REVIEW`. Retries use the same durable UUID in `X-Refund-Idempotency` and exactly the same request body, including after an ambiguous timeout. Processing leases expire after two minutes. Gateway reads and writes have 30-second timeouts. A failed refund entity is retained for review; the worker never creates a replacement with a new key automatically.

The booking's payment status becomes `REFUNDED` only after all collected portions are confirmed processed. A submitted refund does not mean bank credit has arrived. Razorpay documents normal refunds as typically taking 5–7 working days. Its API `processed` status is the application confirmation, not an independent bank-statement verification.

`GET /api/v1/bookings/:bookingId/payment` exposes authenticated `refunds[]` entries with method, rupee amount, destination (`DOCNITY_WALLET`, `ORIGINAL_PAYMENT_SOURCE`, `MANUAL`), status, gateway refund ID and processed timestamp. Access is limited to the patient owner, assigned provider or admin. Wallet credits, wallet balance changes and refund completion commit together. Non-wallet money is never credited into the Docnity wallet.

Monitor backend `Booking refund ...` errors and review unresolved records:

```sql
SELECT "id", "bookingId", "method", "amountPaise", "status", "attempts",
       "gatewayRefundId", "lastError", "nextAttemptAt"
FROM "booking_refunds"
WHERE "status" <> 'PROCESSED'
ORDER BY "createdAt";
```

For `REVIEW`, verify the payment and refund in the Razorpay dashboard first. Do not delete financial rows, change the amount, reset a payment to unpaid for another checkout, or generate a new refund key to bypass a timeout. Resolve account/balance/configuration problems, then requeue the **same** intent only after review. If the existing gateway refund itself failed, handle a replacement through a reviewed support process; do not blindly replay it as a new refund. A later verified gateway processed event can reconcile a reviewed record.

## Verification

```powershell
node scripts/test-booking-refunds.mjs
node node_modules/typescript/bin/tsc --noEmit --incremental false
```

The test harness starts a disposable local PostgreSQL database, applies the actual refund migration, and exercises cancellation, wallet ledger credits, authenticated HTTP endpoints, signed webhooks, duplicate delivery, parallel workers, crash leases and gateway timeout/error paths. Razorpay is mocked in this suite; it does not test a real bank settlement or silently use `.env` customer payments. Its embedded PostgreSQL test dependency is under `node_modules/.provider-test-tools` in this workspace.

For a real Razorpay **test-mode** acceptance run, create a disposable app booking, pay with test checkout, then cancel through the app. Verify exact wallet and online amounts using the payment endpoint and Razorpay dashboard. Test online-only, wallet-only and split payment bookings; replay the signed webhook and restart the backend with a refund queued. Supply a designated disposable test booking/payment ID before an agent refunds an existing test payment. Test mode cannot verify a real bank credit. Live money movement and bank settlement have not been tested by the automated suite.

Sources: [Razorpay idempotent normal refunds](https://razorpay.com/docs/api/refunds/normal-refunds-idempotent/), [refund webhook events](https://razorpay.com/docs/webhooks/refunds/).

### Verification recorded on 17 October 2026

- 20 integration tests passed against disposable PostgreSQL with mocked Razorpay.
- Backend TypeScript and `git diff --check` passed.
- The configured Razorpay test key authenticated successfully against its real payments read API. No payment or refund was created by this check.
- After database connectivity recovered, `202610160003_booking_refunds` was applied to the configured database and recorded in Prisma migration history; the new table initially contained zero refund records. Automatic online refunds remain disabled until explicitly enabled in the environment.
- A real checkout-to-refund test is pending a designated disposable test booking/payment and reachable database. Real bank settlement has not been tested.
