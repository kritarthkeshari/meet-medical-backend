-- When a home-care service is carried out, and what it costs area by area.

-- Working days, bookable windows and booking rules for a service.
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "workingDays" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "timeSlots" JSONB;
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "slotMinutes" INTEGER NOT NULL DEFAULT 60;
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "minNoticeMinutes" INTEGER NOT NULL DEFAULT 120;
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "freeCancelHours" INTEGER;
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "rescheduleAllowed" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "nursing_services" ADD COLUMN IF NOT EXISTS "refundPolicy" TEXT;

-- Price of a single visit, per serviced area.
ALTER TABLE "service_locations" ADD COLUMN IF NOT EXISTS "basePrice" DECIMAL(10,2);
ALTER TABLE "service_locations" ADD COLUMN IF NOT EXISTS "perDayPrice" DECIMAL(10,2);
ALTER TABLE "service_locations" ADD COLUMN IF NOT EXISTS "strikeBasePrice" DECIMAL(10,2);
ALTER TABLE "service_locations" ADD COLUMN IF NOT EXISTS "strikePerDayPrice" DECIMAL(10,2);

-- Price of a care package, per serviced area.
CREATE TABLE IF NOT EXISTS "care_plan_location_prices" (
    "id" TEXT NOT NULL,
    "carePlanId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "price" DECIMAL(10,2) NOT NULL,
    "strikePrice" DECIMAL(10,2),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "care_plan_location_prices_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "care_plan_location_prices_carePlanId_locationId_key"
    ON "care_plan_location_prices"("carePlanId", "locationId");
CREATE INDEX IF NOT EXISTS "care_plan_location_prices_locationId_idx"
    ON "care_plan_location_prices"("locationId");

DO $$ BEGIN
    ALTER TABLE "care_plan_location_prices"
        ADD CONSTRAINT "care_plan_location_prices_carePlanId_fkey"
        FOREIGN KEY ("carePlanId") REFERENCES "care_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
    ALTER TABLE "care_plan_location_prices"
        ADD CONSTRAINT "care_plan_location_prices_locationId_fkey"
        FOREIGN KEY ("locationId") REFERENCES "locations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- The area a booking was priced in.
ALTER TABLE "nursing_requests" ADD COLUMN IF NOT EXISTS "locationId" TEXT;

-- The service a review is about, held directly.
ALTER TABLE "reviews" ADD COLUMN IF NOT EXISTS "nursingServiceId" TEXT;

DO $$ BEGIN
    ALTER TABLE "reviews"
        ADD CONSTRAINT "reviews_nursingServiceId_fkey"
        FOREIGN KEY ("nursingServiceId") REFERENCES "nursing_services"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Existing nursing reviews already know their service through the request.
UPDATE "reviews" r
   SET "nursingServiceId" = nr."nursingServiceId"
  FROM "nursing_requests" nr
 WHERE r."nursingRequestId" = nr."id"
   AND r."nursingServiceId" IS NULL;

-- A job completed without a provider assigned is still rateable for the service.
ALTER TABLE "reviews" ALTER COLUMN "staffProfileId" DROP NOT NULL;
