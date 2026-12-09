# Provider and account deletion requests

## Release order

1. Back up the target database and review the two new migrations.
2. Run `npx prisma migrate deploy` in the backend deployment, then generate the Prisma client/build the API as normal.
3. Deploy the API before releasing the website and Flutter apps. Do not use `db push` as the release procedure: the migrations include partial unique indexes and the provider registration backfill.

Migrations: `202610160001_provider_requests`, `202610160002_account_deletion_requests`.
The provider migration backfills pending doctor/nurse/physio/caretaker registrations with submitted documents. Draft registrations do not enter the queue. Legacy snapshots are identified explicitly in the admin panel.

## Provider requests

The separate `/admin/provider-requests` panel supports server-side filters, search and page limits 10/20/50/100. New registrations and profile completion submissions are saved transactionally with a canonical credential snapshot. Unchanged resubmission reuses a pending request; changed submissions supersede it. Admin review checks the current profile version and required fields. Legacy staff approval buttons use this same audit path.

Persisted admin submission and provider decision outboxes retry at startup and every 60 seconds. Admin notification keys and provider inbox IDs deduplicate stored alerts; push delivery is at least once. The default admin event rules are `provider.registration_submitted` and `provider.profile_submitted`. Existing admin notification settings still apply. Missing migration tables produce a warning and workers resume after migration.

## Account deletion requests

Website `/delete-account` is always linked in the footer, including when customised footer links are saved. Both mobile apps expose Account deletion in their profile screens, and provider pending-review screens also expose it. Push status taps open privacy controls, not a booking/call.

Owner endpoints under `/api/v1/account/deletion-requests` require a real account token and use the authenticated ID only. They accept patient, staff and vendor accounts, including restricted accounts with a still-valid token. Administrative accounts use their own account-management process. If sign-in is unavailable, the public page directs the owner to support for identity verification; an email/phone alone never authenticates or submits on another account's behalf.

- GET `/`: recent 20 requests, outcome, retention explanation and owner-safe event history.
- POST `/`: `{ acknowledged: true, reason?: string }`; one active request per owner, enforced by a database partial unique index and user-row lock.
- POST `/:id/cancel`: `{ version: number }`; pending requests only.

Admin queue `/admin/account-deletion-requests` is ADMIN-only with server-side pagination, status and search. POST `/api/v1/admin/account-deletion-requests/:id/review` requires version, outcome and a valid transition. Pending requests may enter review or be rejected with explanation. Reviewed requests can be rejected or recorded completed. Completion requires retainedData and processingConfirmed=true. Row locks and versions reject concurrent or stale actions. Every state change records actor/time/note; owner responses omit administrative actor IDs.

**This is a request and recorded processing workflow. It does not automatically purge application records, uploaded objects, backups, financial or medical data.** An authorised operator must verify ownership, settle open services/balances, process the actual deletion/anonymisation and document retained records, basis and applicable retention period through the organisation's data operations procedure before marking completed. The UI explicitly states this limitation; a completed workflow record alone is not proof a purge ran. No fixed processing or retention period is invented. Requests retain a minimal audit record and nullable account relation, so deleting a user does not delete the request audit.

Owner inbox notifications use persistent event IDs; push retries are at least once. Admin submissions use `account.deletion_requested`. The admin notification rule may be customised in notification settings.

## Verification

The dedicated isolated integration runner never reads production DATABASE_URL for writes. It starts local PostgreSQL on 127.0.0.1:54429, creates a unique temporary test database, applies the pre-change baseline and both actual migrations, checks legacy backfill and exercises real HTTP/auth/service/database paths. Only external OTP and push transports are mocked. It drops its own test database and stops its own database process; PostgreSQL test files remain under ignored node_modules.

Install isolated test tools without changing app dependencies:

```sh
npm install --prefix node_modules/.provider-test-tools --no-save --package-lock=false embedded-postgres@18.4.0-beta.17 playwright
node scripts/test-provider-requests.mjs
```

The browser test uses installed Chrome on Windows and a separate Next.js dev/build directory and port 3031. It does not stop the user's existing dev server. Run heavyweight Flutter/web/database checks sequentially on memory-constrained machines. General legacy E2E setup is not used: it performs destructive table cleanup against its configured database.

Flutter regression tests include `test/account_deletion_page_test.dart` in each app and provider registration, OTP, profile completion and approval tests. These are widget/contract tests; physical-device push delivery still depends on deployed API, migrations, Firebase credentials and device permissions.
