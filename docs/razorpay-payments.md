# Razorpay payments (admin)

One place to see every Razorpay payment, whatever it paid for, and to refund it. The admin screen is at `/admin/payments`; the API is under `/api/v1/admin/razorpay-payments`, behind `authenticate` and `restrictTo(ADMIN)`.

Cancellation refunds still belong to [booking-refunds.md](booking-refunds.md). This ledger sits beside that flow and does not replace it.

## How payments get here

- **Webhook:** `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `qr_code.credited` and `refund.*` are written to the ledger before any settlement runs, so a capture that fails to settle is still on record. Add `payment.authorized` and `order.paid` to the dashboard subscription.
- **Pull from Razorpay:** a worker in `src/server.ts` lists Razorpay's own payments and refunds every 5 minutes, from a saved cursor with a one-hour overlap. This is what finds a capture no webhook or callback reported. The first run walks the whole account. "Check Razorpay now" runs it on demand.

A captured webhook with no matching booking now returns 200 once it is on the ledger. It used to return 500, which Razorpay retries and eventually disables the webhook over.

Rows carry `gatewayMode`, and the screen only shows the current `RAZORPAY_MODE`. Test rows stay hidden after switching to live keys.

## What gets flagged

`razorpay-classify.ts` compares each payment with local bookings, wallet top-ups and provider collections. It is pure and unit tested.

| Flag | Meaning | Usual action |
| --- | --- | --- |
| `CAPTURED_NO_BOOKING` | Captured, nothing local matches | Refund |
| `ORDER_MISMATCH` | Notes name a booking, but it holds a different order | Refund |
| `CAPTURED_NOT_SETTLED` | Booking matches, never marked paid | Retry settlement |
| `AMOUNT_MISMATCH` | Captured amount differs from what the booking expected | Inspect, refund |
| `DUPLICATE_PAYMENT` | Booking already paid by another payment | Refund; the booking is untouched |
| `BOOKING_CANCELLED_NO_REFUND` | Closed booking, money not returned, no refund queued | Refund |
| `BOOKING_STUCK` | Paid, still unaccepted `stuckBookingHours` after it was due | Assign or cancel |
| `TOPUP_NOT_CREDITED` | Captured top-up not in the wallet | Retry settlement |
| `COLLECTION_NOT_SETTLED` | Captured QR collection still open | Retry settlement |
| `REFUND_STUCK` | A refund needs review, or stopped moving | Release, retry or void |
| `AUTHORIZED_NOT_CAPTURED` | Money held, never captured | Inspect on the dashboard |

Settlement flags wait 10 minutes, so a checkout in flight is not reported. "Mark as reviewed" removes a payment from the attention view, and from automation, until a different flag appears.

## Refund safety

- **Never above what was paid.** Under a per-payment advisory lock, the remaining amount is the captured amount minus the larger of Razorpay's `amount_refunded` (read fresh) and the sum of local claims. `REVIEW` rows keep their claim until voided. `FAILED` and `VOIDED` release it. Razorpay enforces the same limit on its side.
- **Idempotent.** The screen creates one UUID per open refund dialog. The same key returns the same refund, and a different amount under that key is a 409. Retries send the row id as `X-Refund-Idempotency` and first look for an existing Razorpay refund carrying that id, so a lost response cannot pay twice.
- **Attributed.** Every refund and action needs a reason and is written to `razorpay_payment_actions` with the actor. That table has no update path.
- **Extra confirmation.** Refunding a paid open booking, a credited top-up or a settled collection returns 409 unless the admin acknowledges the risk. Rules can never acknowledge it.
- **Booking state.** A full refund marks the payment returned (`paymentStatus: REFUNDED`, online split `REFUNDED`). **It does not cancel the booking.** A partial refund changes neither. A duplicate capture never touches the booking.
- **Keys.** Refunds are refused unless the key prefix matches `RAZORPAY_MODE`.

## Cancellation refunds

An online intent in `booking_refunds` that is queued blocks a new refund on that payment, with a prompt to release it. Release runs that intent even while `BOOKING_AUTO_REFUNDS_ENABLED=false`, because an admin asked for it. A failed gateway refund is never replayed: issue a new one, and once the whole payment is back, open intents close. The cancellation worker will not send a full refund over a separate part refund; it moves to `REVIEW`.

## Automation

Stored in `app_configs` under `RAZORPAY_AUTOMATION`. **Everything defaults to off: master switch off, every rule off, dry run on.**

| Rule | Acts on | Default wait |
| --- | --- | --- |
| `REFUND_NO_BOOKING` | `CAPTURED_NO_BOOKING` | 24h |
| `REFUND_CANCELLED_BOOKING` | `BOOKING_CANCELLED_NO_REFUND` | 6h |
| `REFUND_DUPLICATE_PAYMENT` | `DUPLICATE_PAYMENT` | 6h |
| `RETRY_SETTLEMENT` | Settlement flags; moves no money out | 1h |

Rules refund only payments that were captured after the master switch went on, have been flagged for at least the wait, are unreviewed, need no risk acknowledgement, and fit the per-refund (default ₹5,000) and daily (default 20) limits. Each refund re-reads Razorpay first and rechecks the flag. The idempotency key is `auto_<rule>_<paymentId>`, so a rule refunds a payment once. Dry run records what it would do. Turning on live refunds in the screen needs an explicit confirmation.

There is deliberately no rule that cancels a stuck booking and refunds it. That decision stays with an admin.

## Rollout

```powershell
node node_modules/prisma/build/index.js generate
node scripts/apply-razorpay-ledger-migration.cjs
```

The script creates only the three new tables and resolves `202611090001_razorpay_payment_ledger`. It refuses if any of those tables already exists without history, and it is safe to run again. Apply it before starting the new backend. Do not use a blanket `migrate deploy`: this database has older history drift.

The first pull after deploy loads the account's payment history into the ledger. It moves no money.

## Verification

```powershell
node scripts/test-razorpay-payments.mjs
node node_modules/jest/bin/jest.js --selectProjects unit --testPathPatterns razorpay-classify
```

The first starts a disposable PostgreSQL, applies the real migrations, fails if the SQL and `schema.prisma` disagree on these tables, and runs against a fake Razorpay that enforces refund limits and idempotency. It cannot reach Razorpay or the `.env` database.
