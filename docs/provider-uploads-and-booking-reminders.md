# Provider uploads and booking reminders

## Upload behavior

All provider registration/profile upload APIs use `ProviderUploadService`. It validates the actual bytes, supplies the correct filename extension and MIME type, and allows files up to and including 10 MiB, matching `MAX_UPLOAD_BYTES` in the backend. UI labels now show 10 MB. Profile-photo capture remains camera-only; pharmacy documents can also be selected as PDFs through the shared document picker.

Uploads have 90 seconds on the client; the storage operation is bounded to 60 seconds. Empty, unreadable, oversized, unsupported/damaged files, expired sessions, rate limits, network failures, malformed responses and storage failures receive distinct messages. Lab and pharmacy no longer discard the backend error. Failed replacement uploads retain the previous saved document.

### EC2 proxy configuration

An HTML 413 can come from nginx before the API sees the file. A file near 1 MiB can exceed nginx's body limit once multipart overhead is added. Include `deploy/nginx/docnity-upload-limits.conf` inside the existing API server block (or the upload location if it overrides that block). It allows a 12 MiB request around a 10 MiB file. Validate with `sudo nginx -t`, then reload nginx. This repository change does not modify the live EC2 configuration.

## Reminder behavior

The backend checks accepted/assigned and ongoing doctor, service, nursing and lab bookings every minute. It sends both patient and provider a reminder at the applicable 24-, 12- and 6-hour window before each visit. A booking created inside a later window receives that window's reminder, without a burst of missed earlier reminders.

For attendance plans, every unfinished attendance date has its own schedule and reminder identity. Completed dates stop reminding even while the overall plan remains active. Provider-only reminders start when the visit is due and repeat every six hours until attendance is completed or that service day ends. The following day's schedule is independent. Single visits stop when the booking completes. Dates and displayed times follow Asia/Kolkata.

PostgreSQL delivery leases prevent competing workers from sending the same reminder simultaneously. Stable inbox IDs survive restarts; temporary push failures retry after five minutes. Push retries use the same Android tag/APNs collapse ID. Delivery is at least once: a process crash after FCM accepts a message but before its acknowledgement is saved can cause a retry. Assignment, status, schedule and attendance are checked again immediately before sending. Cancelled, completed and unassigned bookings are skipped.

Notifications remain in the inbox when no device is registered. Push visibility depends on a valid registered device, notification permission and FCM delivery; no real patient/provider messages were intentionally sent for validation.

## Deployment

1. Apply `prisma/migrations/202610290001_booking_reminder_deliveries/migration.sql` through the normal Prisma migration deployment. It adds the reminder ledger and attendance lookup indexes; it does not alter attendance records.
2. Build and restart the backend. If the migration is absent, the worker logs a clear instruction and waits; it resumes automatically after the table is present.
3. Apply the nginx snippet where needed, then rebuild/release the provider and patient apps for upload messages and reminder navigation.

Migration `202610290001_booking_reminder_deliveries` was applied on 29 October 2026 to the configured `docnity` PostgreSQL database. The reminder table, all four indexes and Prisma history were verified. Existing booking and attendance rows were unchanged. Historical migration-history gaps were not replayed. `scripts/apply-booking-reminders-migration.cjs --check` verifies this migration independently.

The nginx configuration and backend/app release remain deployment steps; applying this migration does not deploy or restart backend code.

## Validation

- Backend: 73 targeted tests passed, covering multipart uploads from 1 byte through 10 MiB, over-limit/empty/unsupported files, storage failures, reminder boundaries, every service source, IST midnight, daily attendance, cancellation/rescheduling/reassignment, leases, retries and push payloads.
- Upload validation exercised all 11 provider upload entry points. A real local multipart upload taking six seconds passed; timeouts and malformed success responses were rejected correctly.
- All 25 upload-service/role checks passed, and all 18 caretaker notification/contact tests passed after isolating the attendance retry fixture's booking ID.
- Patient tests passed for reminder booking navigation across doctor, service, nursing and lab bookings, including rejected/malformed responses.
- TypeScript compilation and Prisma schema validation passed. Targeted Dart analysis reported no errors or warnings; style suggestions remain. Physical-device notification delivery and live EC2 proxy/storage checks remain deployment verification steps.
