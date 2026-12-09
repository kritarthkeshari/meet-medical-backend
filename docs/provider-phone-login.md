# Provider mobile login

The provider app defaults to Mobile OTP. Existing providers enter their registered
10-digit Indian mobile number, receive a six-digit WhatsApp code, and sign in to
their saved account. Password login remains available.

## API

- `POST /api/v1/auth/provider-phone-otp/login/request` accepts `{ "phone": "+919876543210" }`.
  On successful gateway acceptance, `data.challengeId` identifies the challenge.
- `POST /api/v1/auth/provider-phone-otp/login/verify` accepts
  `{ "phone": "+919876543210", "code": "123456", "challengeId": "<issued UUID>" }`.
  Returns `data.token` and `data.user` with provider type and registration status.

The server infers STAFF or VENDOR from the existing account. Patient, admin,
support-agent and unregistered numbers cannot use this flow. It creates no
accounts and does not alter provider approval. Approved providers use their
normal dashboard; pending or incomplete registrations use existing routing.

Delivery reuses the patient app's BhashSMS WhatsApp gateway and `doc_otp` template.
Configure `BSMS_USER`, `BSMS_PASSWORD`, and an HTTPS `BSMS_URL` on the backend.
No credentials or verification code are returned to the app. Codes expire after
five minutes, allow five failed attempts, and can be used once. Resends have a
60-second cooldown and replace the previous challenge; IP request and verify
limits also apply. The gateway accepting a message does not establish that the
recipient has received it.

## Rollout

1. Ensure the deployed database has the `auth_otp_challenges` table from
   `20261006120000_auth_otp_challenges`. Use the site's established migration
   procedure; historical databases created without migration history require
   baselining before `prisma migrate deploy`.
2. Resolve the missing doctor-pricing columns separately using
   `202610130001_doctor_mode_pricing` before testing doctor profile and pricing
   endpoints. OTP verification selects only the doctor fields required for
   session routing, but other endpoints still require the current schema.
3. Configure the existing WhatsApp gateway credentials, build and deploy the
   backend, then rebuild and release the provider app.
4. Verify delivery and login with a registered provider number in staging.
   Check approved and pending routing, wrong codes, resending, and suspended
   accounts. Live delivery is not covered by the automated tests.
