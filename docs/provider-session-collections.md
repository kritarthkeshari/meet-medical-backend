# Provider session collections

The collection API verifies the assigned staff/vendor and reads booking payment confirmation from the database. It never treats an app-supplied payment flag as confirmation.

- A prepaid booking with no new session items returns `PAID` with an amount of zero; the app proceeds without a collection screen.
- A prepaid booking with extras collects only those extras. For an unpaid cash booking, the unpaid balance after wallet credit is included separately.
- Original online checkout attempts must be reconciled through the existing checkout flow; providers cannot collect their amount again.
- Extra item unit price and quantity are validated and calculated in paise. Providers explicitly enter the new session items; prepaid kit items should not be entered again.
- Razorpay creates a fixed-amount, single-use UPI QR for the exact outstanding collection. Verification reads payments belonging to that QR and independently checks captured status, currency, amount and refunds. There is no static QR fallback or manual online paid flag.
- A cash confirmation shows the amount retained and wallet deduction before mutation. The full extras amount is deducted from the assigned provider wallet in the same database transaction as the collection settlement and a uniquely referenced ledger entry. The original prepaid booking method remains unchanged. A negative provider balance is permitted because the provider retains the matching cash; the popup states this explicitly.
- Booking locks and a unique collection per booking serialize repeated confirmations. Issued/settled item lists cannot be silently changed. Reopening the completion flow recovers that invoice.
- An issued QR cannot be switched to cash, because an in-flight payment could still capture. Verify it or reconcile with support. Cancellation or unknown historical payment state also requires reconciliation rather than another charge.
- Completion guards reject unsettled original payments or session invoices. QR reconciliation also runs from the existing signature-verified Razorpay webhook.

## Deployment

Deploy the backend before the updated provider app:

1. Run `npx prisma migrate deploy` and `npx prisma generate` in the backend deployment. This migration adds `provider_collections` and nullable payment confirmation fields to native lab/pharmacy orders.
2. Build and restart the backend normally.
3. Configure the Razorpay account with UPI QR enabled and the existing key ID/secret. Subscribe the existing `/api/v1/payments/webhook` endpoint to `qr_code.credited` and `payment.captured`, using the configured webhook signing secret.
4. Rebuild/distribute the provider app.

Historical native lab/pharmacy records did not store payment confirmation. The migration deliberately leaves those fields null; reconcile them against actual payment records before collection. New native cash orders record their method and unpaid state explicitly.

The payment and UI tests use mocked gateway responses; no live QR or financial transaction is created by the tests. The migration is saved but is not automatically applied to any database by this change.

Reference: https://razorpay.com/docs/api/qr-codes/
