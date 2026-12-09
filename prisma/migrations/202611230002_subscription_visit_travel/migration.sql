-- Care-plan visits follow the normal home-visit flow: the provider sets off
-- (ON_THE_WAY, with live tracking), reaches the door (ARRIVED), starts, and
-- finishes with the patient's completion OTP. Additive and safe to run twice.
-- Nothing below uses the new enum values, so they may be added in the same
-- transaction (PostgreSQL 12+).

ALTER TYPE "SubscriptionVisitStatus" ADD VALUE IF NOT EXISTS 'ON_THE_WAY';
ALTER TYPE "SubscriptionVisitStatus" ADD VALUE IF NOT EXISTS 'ARRIVED';

ALTER TABLE "subscription_visits" ADD COLUMN IF NOT EXISTS "onTheWayAt" TIMESTAMP(3);
ALTER TABLE "subscription_visits" ADD COLUMN IF NOT EXISTS "arrivedAt" TIMESTAMP(3);
