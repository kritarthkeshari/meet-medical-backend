# Resumable provider registration

Doctor, nurse, physiotherapist, caretaker, lab and pharmacy registration now save
role-specific drafts on the device before account creation and under the signed-in
account after account creation. Authenticated drafts also sync to the backend.
Passwords, OTPs and verification tokens are excluded; users must verify again if
account creation was not completed. Reopening registration or signing in resumes
an unfinished application. Submitted and rejected accounts retain their status /
profile-completion routing.

The final wizard action opens a review of personal/business details,
qualifications and uploaded documents. Edit returns to the relevant wizard step.
The final submission waits for a saved, synchronized draft and carries its version.
Another device's conflicting changes require an explicit reload. Failed uploads
keep the previous successful document. A lost final response can be recovered by
signing in again; server-side request deduplication prevents a second application.

## Deployment

Deploy the backend and additive migration
`202610240001_provider_registration_drafts` before releasing the provider app.
Use the deployment database's established migration workflow; generate Prisma
Client and rebuild the backend. For a restored database without Prisma migration
history, reconcile/baseline its existing schema first; do not blindly replay old
migrations or use `db push` against production. The new migration is additive and
creates only the draft table.
Applied `202610240001_provider_registration_drafts` to the configured `docnity`
database on 2026-10-24 using `node scripts/apply-registration-drafts-migration.cjs`.
Verified all seven columns, the primary key, user foreign key, step check and
Prisma migration-history entry. The new table starts empty; existing records were
not modified. Backend/app code deployment is a separate step.

Existing released clients can still submit without a draft version. New clients
use `GET` and `PUT /api/v1/partner/registration-draft`; the server determines role
and submission state from the authenticated account. Drafts belong to one user.
Pre-account drafts are device-local and cannot transfer to another device.
Successful upload URLs are saved; cancelled or incomplete captures must be retaken.

## Verification

`npm run test:registration:e2e` creates a disposable PostgreSQL Docker container,
uses a fresh isolated database and removes the container on completion. It never
uses the configured application's database URL. The tests cover all six roles,
real HTTP authentication and PostgreSQL transactions, dropped account/save/final
responses, duplicate final retries, concurrent edits, stale reviewed versions,
invalid final-document rollback, draft ownership and credential/size validation.
External SMS, push, payment and file storage providers are mocked.

Provider Flutter tests:
- `test/registration_draft_session_test.dart`
- `test/registration_review_flow_test.dart`
- `test/registration_role_resume_test.dart`

These cover device drafts, restart, role/account isolation, offline recovery,
in-flight edits, storage failure, review/edit navigation, save-and-exit and small
screens. Physical-device camera and operating-system process termination require
an Android/iOS device acceptance check; automated tests simulate those boundaries.

Verified locally: 57 Flutter tests, 68 related backend unit tests, and 13 real
HTTP/PostgreSQL integration cases pass. Backend TypeScript compilation passes;
Flutter analysis reports no errors (existing project warnings remain).
