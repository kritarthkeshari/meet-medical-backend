-- A service that never had a notice period keeps accepting bookings right up to
-- the visit; only a service whose admin sets one gets a minimum.
ALTER TABLE "nursing_services" ALTER COLUMN "minNoticeMinutes" SET DEFAULT 0;
UPDATE "nursing_services" SET "minNoticeMinutes" = 0 WHERE "minNoticeMinutes" = 120;
