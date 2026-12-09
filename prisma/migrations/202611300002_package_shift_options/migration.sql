-- Several shifts per care package, and discounts for booking more nurses.
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "shiftOptions" JSONB;
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "nurseDiscounts" JSONB;
ALTER TABLE "care_plan_location_prices" ADD COLUMN IF NOT EXISTS "shiftRates" JSONB;
