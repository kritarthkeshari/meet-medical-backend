# Provider registration approval notifications

After a successful approval write, the backend saves an inbox notification and sends a visible high-priority FCM message to the user's registered devices. The payload type is `PROVIDER_APPROVED`, with `status`, `role`, and `profileId`. A push failure is logged without undoing the approval. Re-saving an already approved profile does not notify again.

Approval entry points:

- `POST /api/v1/admin/staff/:userId/verify` with `verificationStatus: "APPROVED"` (existing staff-management action).
- `POST /api/v1/users/staff/:staffProfileId/verify` with the existing verification request schema.
- `POST /api/v1/admin/vendors/:userId/verify` with `verificationStatus: "APPROVED"` for lab/pharmacy vendor profiles. This explicit approval action is separate from changing account activation status.

All routes require administrator authentication. The provider app registers its device at `POST /api/v1/notifications/token` using its own bearer token, including while awaiting approval. It refreshes token registration after registration/login, when the token rotates, and on the shared approval screen. Notification taps and foreground approval messages request a server status refresh; the notification itself does not grant dashboard access.

Release the backend and updated provider app together. Production requires Firebase messaging credentials configured for the provider app's Firebase project and notification permission on the device. Verify a pending provider on a physical device by approving from staff management with the app foregrounded, backgrounded, and closed, then tapping the notification. Device delivery has not been verified by the automated unit tests.

Lab and pharmacy registration now create authenticated vendor accounts after real mobile verification. Their vendor profiles are created in the same account transaction; completing business details retains the pending administrative review status.
