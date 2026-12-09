-- Care packages that carry their own shift, rate per shift, discount and long-stay tiers.
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "pricingModel" TEXT;
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "shiftHours" INTEGER;
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "shiftStartTime" TEXT;
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "shiftsPerDay" INTEGER;
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "ratePerShift" DECIMAL(10,2);
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "discountType" TEXT;
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "discountValue" DECIMAL(10,2);
ALTER TABLE "care_plans" ADD COLUMN IF NOT EXISTS "longStayDiscounts" JSONB;
ALTER TABLE "care_plan_location_prices" ADD COLUMN IF NOT EXISTS "ratePerShift" DECIMAL(10,2);
