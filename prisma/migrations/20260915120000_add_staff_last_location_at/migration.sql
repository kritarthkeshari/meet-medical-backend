-- When a provider's stored position was last reported, for the admin live map.
ALTER TABLE "staff_profiles" ADD COLUMN IF NOT EXISTS "lastLocationAt" TIMESTAMP(3);
