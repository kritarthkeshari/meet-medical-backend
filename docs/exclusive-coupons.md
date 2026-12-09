# User exclusive coupons

Admin → Coupons & Offers → New Coupon → Specific user only. Search the
patient's name, phone or email and select the intended account. Set the offer,
validity, service restrictions and usage limits, then save. A blank usage limit
means unlimited; set the per-user limit to 1 for a single-use personal gift.
Existing coupons remain public unless explicitly assigned to a patient.

The user app exposes Profile → My Exclusive Coupons. It fetches
`GET /api/v1/coupons/exclusive` with the current session, displays available
personal offers and lets users copy their code to apply at checkout. Expired,
inactive and exhausted offers are hidden. Pull to refresh loads admin changes.
Network and session errors have an explicit error state. Upcoming assigned offers
are visible on this private screen with their start date; checkout listing and
redemption still reject offers before their validity starts.

## Personal coupon notifications

Creating or newly assigning an active exclusive coupon creates a notification
only for its assigned active patient. Activating an assigned offer or changing its
code also triggers this check. The message includes the coupon code; its payload
uses `EXCLUSIVE_COUPON_ASSIGNED` with the recipient, coupon ID/code and
`MY_EXCLUSIVE_COUPONS` destination. Ordinary edits and public coupons do not
send personal alerts. Expired, exhausted or inactive offers are skipped.

A stable recipient/coupon/code notification ID prevents duplicate alerts.
Coupon ownership is rechecked before delivery. The inbox entry is saved before
push delivery, so a push failure does not undo coupon creation or lose the inbox
alert. System-notification and in-app inbox taps open My Exclusive Coupons;
the app waits for navigation to be ready on cold start and verifies the
signed-in account matches the intended recipient. The destination fetches the
current account's coupons from the authenticated API.

73 backend and 23 Flutter regression checks passed, including recipient scoping,
duplicate prevention, failed push/save, activation, reassignment, future validity,
tap navigation, other-account rejection and existing coupon/chat notification
behavior. No real patient notifications were sent during these tests.

The notification feature requires backend and user-app deployment. It adds no
database schema changes beyond the existing exclusive-coupon migration below.

Public listing excludes exclusive coupons for guests and other accounts.
Authenticated checkout listings include public coupons and that account's own
offers. Validation and redemption derive the user from authentication, never
from a request body or query parameter. Booking checkout rechecks ownership
inside its transaction. Coupon row locks serialize booking/redemption counters
and protect against concurrent admin reassignment during redemption.

## Rollout

1. Apply the additive Prisma migration `20261029000000_user_exclusive_coupons`
   using the project's normal `npm run prisma:deploy` deployment process.
2. Regenerate Prisma Client and deploy the backend, then deploy the admin website.
3. Release the updated Flutter user app to expose the new profile screen.

The migration adds a nullable owner field and an index/foreign key. Deleting
an assigned account deletes its exclusive coupons, so they cannot become public.
Applied to the configured database on 29 October 2026 using
`node scripts/apply-exclusive-coupons-migration.cjs`. The script verifies the
column, index and foreign key and records the migration checksum atomically.
It applies only this migration; older pending migrations are left unchanged.
Backend, website and app deployment are still required.
