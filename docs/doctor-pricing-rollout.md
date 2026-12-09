# Doctor home and video consultation pricing

Doctor fees and Docnity commission are independently configurable for home visits and video consultations in Staff Management → Fees & commission. Both patient totals include commission. Existing bookings retain their recorded amount, doctor fee and commission.

Provider Profile → Consultation fees shows the approved split for each service and permits a fee request. Requests do not change approved prices, commissions, account approval or online availability. Only admin approval activates requested doctor fees. Rejection leaves existing prices intact. Direct admin pricing changes supersede pending requests. Public-profile editing rejects pricing fields.

## Deployment order

1. Apply the migration `202610130001_doctor_mode_pricing` with the normal `prisma migrate deploy` process. It preserves existing doctors' fee and commission in both consultation modes and creates a fee-review table with a unique pending-request index.
2. Generate Prisma Client, build and deploy the backend.
3. Deploy the admin frontend and rebuild the patient and provider apps.

Do not release the new provider fee page before deploying its backend endpoints. It handles an unavailable API with a retry message, but fee requests require the new backend and migration.

## Verification

Automated tests exercise pending/approved/rejected requests, duplicate and cross-doctor requests, approval rollback, direct admin pricing, immutable booking snapshots, home/video patient totals, public-profile bypass prevention, provider form errors and wallet/session lifecycle regression.

A real database/device end-to-end run has not been performed: `.env.test` is absent and the local Docker database runtime is stopped. The existing E2E suite's setup pushes schema and truncates public tables; it must only be run against a confirmed disposable test database.

After staging deployment, verify with separate doctor, admin and patient accounts:

1. Set home fee 700 + commission 200 and video fee 400 + commission 100. Patient listing, detail and confirmation must show 900 for home and 500 for video.
2. Submit provider fees 900 and 600. Patient prices must stay 900 and 500 while pending; reject once and verify they remain unchanged.
3. Submit again and approve. New patient totals must become 1100 and 700, retaining the admin commissions.
4. Open a booking created before approval. Its price and doctor payout must remain at the original snapshot. Complete it with payment and OTP; wallet credit must equal the booked doctor fee once.
5. Retry approval or submit a second pending request. Both must be refused without changing prices or paying twice.
