# Provider registration and existing-account actions

Provider registration requires a real six-digit WhatsApp OTP through the configured BSMS gateway. Existing phone numbers and case-insensitive emails are rejected before delivery, at verification, and again before account creation. Indian numbers are stored as `+91` plus ten digits; duplicate checks also cover legacy ten-digit and `91` representations.

`POST /api/v1/auth/provider-phone-otp/registration/request` accepts `phone`, `email`, and `staffType`. The matching `/verify` endpoint additionally requires `code` and `challengeId`. Verification returns a ten-minute `registrationToken` bound to the same phone, email, and role. This is a registration proof, not an authenticated application session. Provider signup endpoints validate it on the server. OTPs expire after five minutes, allow five incorrect attempts, and have a sixty-second resend cooldown.

The existing-account prompt contains no account record or session token. It opens a fresh login screen after clearing stale local authentication; changing or blurring registration fields never logs in in the background. Viewing registration status requires normal password login or a real login OTP. Public administrator registration is rejected, and `/auth/temp-toggle-status` is permanently disabled with HTTP 410.

Doctor final uploads now use `/partner/doctor/register?submit=true`; the backend also recognises the final `step: 3` payload from older apps. Previously approved final applications stored only in registration drafts are recovered once into the profile's fields, qualifications, and documents. Missing credentials remain required, and approval is preserved only for records already approved by an administrator.

Deploy the updated backend and provider application together. Old app builds using demo OTPs will be rejected by the new server. Automated tests mock WhatsApp delivery; live delivery to a physical phone still needs verification against the configured gateway. No database schema migration is needed for these changes.
